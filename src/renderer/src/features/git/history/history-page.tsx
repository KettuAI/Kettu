import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { BranchGraphCommit, GitStatus } from '@shared/git'
import {
  HISTORY_GRAPH_MAX_SIDE_LANES,
  HISTORY_WIP_OID,
  historyGraphColumnMetrics,
  type HistoryScope,
} from '@shared/git-history-graph'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage, host } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { useUiScale } from '@renderer/lib/ui-scale'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { executeCherryPick, executeRevert } from '@renderer/stores/git-commit-actions'
import { openChangeDiff } from '../open-change-diff'
import { GitButton } from '../parts/button'
import { GitContextMenu } from '../parts/context-menu'
import { pointAnchor, type GitContextMenuAnchor } from '../parts/context-menu-anchor'
import { GIT_ROW_HEIGHT, gitVirtualRowsGlide } from '../parts/list-rows'
import { BranchSwitcherPopover, type BranchFromCommit } from '../switcher'
import { loadCommit } from '../use-git-data'
import { CommitAuthors } from './commit-authors'
import { commitPeople } from './commit-authors-model'
import { CommitContextMenuItems } from './commit-menu'
import { HistoryCommitDetails } from './history-commit-details'
import { HistoryCommitRow, HistoryWipRow } from './history-commit-row'
import { HistoryFilterEmptyState } from './history-filter-field'
import { HistoryGraphColumn } from './history-graph-column'
import type { HistoryGraphData } from './use-history-graph'

const DEFAULT_VIEWPORT_HEIGHT = 480
const OVERSCAN_ROWS = 18
const WINDOW_HYSTERESIS_ROWS = 5
const LOAD_MORE_THRESHOLD_PX = 240
const DEFAULT_EXPANDED_HEIGHT = 120
const WIDE_ROW_AUTHOR_MIN_WIDTH = 560

interface VirtualRange {
  start: number
  end: number
  visibleStart: number
  visibleEnd: number
}

const EMPTY_RANGE: VirtualRange = { start: 0, end: 0, visibleStart: 0, visibleEnd: 0 }

function rowTopAt(
  index: number,
  rowHeight: number,
  expandedIndex: number,
  expandedHeight: number,
): number {
  return index * rowHeight + (expandedIndex >= 0 && index > expandedIndex ? expandedHeight : 0)
}

function indexAtScrollY(
  y: number,
  rowHeight: number,
  totalRows: number,
  expandedIndex: number,
  expandedHeight: number,
): number {
  if (totalRows <= 0 || y <= 0) return 0
  if (expandedIndex < 0 || expandedHeight <= 0) {
    return Math.min(totalRows - 1, Math.floor(y / rowHeight))
  }
  const expandedTop = (expandedIndex + 1) * rowHeight
  if (y < expandedTop) return Math.min(totalRows - 1, Math.floor(y / rowHeight))
  if (y < expandedTop + expandedHeight) return expandedIndex
  return Math.min(totalRows - 1, Math.floor((y - expandedHeight) / rowHeight))
}

function computeVirtualRange(
  scrollTop: number,
  viewportHeight: number,
  totalRows: number,
  rowHeight: number,
  expandedIndex: number,
  expandedHeight: number,
): VirtualRange {
  if (totalRows <= 0) return EMPTY_RANGE
  const effectiveHeight = Math.max(rowHeight, viewportHeight)
  const visibleStart = indexAtScrollY(
    scrollTop,
    rowHeight,
    totalRows,
    expandedIndex,
    expandedHeight,
  )
  const visibleEnd =
    indexAtScrollY(
      scrollTop + effectiveHeight,
      rowHeight,
      totalRows,
      expandedIndex,
      expandedHeight,
    ) + 1
  return {
    start: Math.max(0, visibleStart - OVERSCAN_ROWS),
    end: Math.min(totalRows, visibleEnd + OVERSCAN_ROWS),
    visibleStart,
    visibleEnd: Math.min(totalRows, visibleEnd),
  }
}

export interface HistoryPageProps {
  status: GitStatus
  panelProjectPath?: string
  scope: HistoryScope
  graph: HistoryGraphData
  searchOpen?: boolean
  onOpenSearch?: () => void
  onCloseSearch?: () => void
  /** Fade mode: non-null OID set keeps matches lit and fades non-matching rows. */
  fadeMatchOids?: ReadonlySet<string> | null
  activeMatchOid?: string | null
  activeMatchPosition?: number
  /** Hides branch graph column (used when showing older Git-filtered matches directly). */
  hideGraph?: boolean
  /** Centered status override while searching slowly, stopped, or when filter has 0 matches. */
  filterStatus?: 'searching' | 'stopped' | 'no-matches' | null
  filterHasPickaxe?: boolean
  onStopFilter?: () => void
  onRetryFilter?: () => void
  onClearFilter?: () => void
  onOpenChanges: () => void
  /** Controlled selected/expanded commit OID shared across narrow <-> maximized transitions. */
  selectedOid?: string | null
  onSelectOid?: (oid: string | null) => void
  /** Initial scrollTop getter restored when returning from the maximized History table. */
  getInitialScrollTop?: () => number
  onScrollTopChange?: (scrollTop: number) => void
  /** Optional custom author renderer in rows (for future co-author avatar stacks). */
  renderRowAuthor?: (commit: BranchGraphCommit) => ReactNode
  /** Optional custom author renderer in details (for future co-author avatar stacks). */
  renderDetailsAuthor?: (commit: BranchGraphCommit) => ReactNode
  /** Optional commit context menu handler (for future commit actions). */
  onCommitContextMenu?: (event: MouseEvent<HTMLElement>, commit: BranchGraphCommit) => void
}

/**
 * Unified History tab combining the branch graph on the left and commits on the right in shared
 * 26 px virtualized `.kg-row` items. Supports 5,000+ commits smoothly, single-commit inline
 * expansion, search dimming/navigation, and an uncommitted-changes row at the top.
 */
export function HistoryPage({
  status,
  panelProjectPath,
  scope,
  graph,
  searchOpen = false,
  onOpenSearch,
  onCloseSearch,
  fadeMatchOids = null,
  activeMatchOid = null,
  activeMatchPosition = -1,
  hideGraph = false,
  filterStatus = null,
  filterHasPickaxe = false,
  onStopFilter,
  onRetryFilter,
  onClearFilter,
  onOpenChanges,
  selectedOid: controlledSelectedOid,
  onSelectOid,
  getInitialScrollTop,
  onScrollTopChange,
  renderRowAuthor,
  renderDetailsAuthor,
  onCommitContextMenu,
}: HistoryPageProps) {
  const { t, i18n } = useTranslation('git')
  const scale = useUiScale()
  const rowHeight = GIT_ROW_HEIGHT * scale
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)

  const viewKey = `${status.projectPath}\0${scope}`
  const [expandedState, setExpandedState] = useState<{ key: string; oid: string | null }>({
    key: viewKey,
    oid: controlledSelectedOid ?? null,
  })
  const [expandedHeight, setExpandedHeight] = useState(DEFAULT_EXPANDED_HEIGHT)
  const [viewportWidth, setViewportWidth] = useState(0)
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)
  const expandedOid =
    controlledSelectedOid !== undefined
      ? controlledSelectedOid
      : expandedState.key === viewKey
        ? expandedState.oid
        : null

  const [menuState, setMenuState] = useState<{
    commit: BranchGraphCommit
    anchor: GitContextMenuAnchor
    fromPoint: boolean
  } | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [branchFromState, setBranchFromState] = useState<{
    commit: BranchFromCommit
    anchor: GitContextMenuAnchor
  } | null>(null)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const bindScrollRef = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el
    setScrollEl(el)
  }, [])
  const listRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  const viewportHeightRef = useRef(DEFAULT_VIEWPORT_HEIGHT)
  const scrollRafRef = useRef<number | null>(null)
  const appliedInitialRef = useRef<string | null>(null)
  const prevViewKeyRef = useRef(viewKey)

  const rows = graph.layout.rows
  const totalRows = rows.length

  const rowIndexByOid = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < rows.length; i++) map.set(rows[i]!.oid, i)
    return map
  }, [rows])

  const activeExpandedOid =
    expandedOid !== null && graph.commitsByOid.has(expandedOid) ? expandedOid : null
  const expandedRowIndex =
    activeExpandedOid !== null ? (rowIndexByOid.get(activeExpandedOid) ?? -1) : -1
  const effectiveExpandedHeight = expandedRowIndex >= 0 ? expandedHeight : 0

  const [range, setRange] = useState<VirtualRange>(() =>
    computeVirtualRange(0, DEFAULT_VIEWPORT_HEIGHT, totalRows, rowHeight, -1, 0),
  )

  const latestRef = useRef({
    totalRows,
    rowHeight,
    expandedRowIndex,
    effectiveExpandedHeight,
    hasMore: graph.hasMore,
    loadingMore: graph.loadingMore,
    loadMoreError: graph.loadMoreError,
    loadMore: graph.loadMore,
    onScrollTopChange,
  })
  useLayoutEffect(() => {
    latestRef.current = {
      totalRows,
      rowHeight,
      expandedRowIndex,
      effectiveExpandedHeight,
      hasMore: graph.hasMore,
      loadingMore: graph.loadingMore,
      loadMoreError: graph.loadMoreError,
      loadMore: graph.loadMore,
      onScrollTopChange,
    }
  }, [
    effectiveExpandedHeight,
    expandedRowIndex,
    graph.hasMore,
    graph.loadMore,
    graph.loadMoreError,
    graph.loadingMore,
    onScrollTopChange,
    rowHeight,
    totalRows,
  ])

  useLayoutEffect(() => gitVirtualRowsGlide(listRef.current), [totalRows])

  const syncRange = useCallback((scrollTop: number, viewportHeight: number, force = false) => {
    const cur = latestRef.current
    setRange((existing) => {
      if (cur.totalRows <= 0)
        return existing.start === 0 && existing.end === 0 ? existing : EMPTY_RANGE
      const visibleStart = indexAtScrollY(
        scrollTop,
        cur.rowHeight,
        cur.totalRows,
        cur.expandedRowIndex,
        cur.effectiveExpandedHeight,
      )
      const visibleEnd =
        indexAtScrollY(
          scrollTop + Math.max(cur.rowHeight, viewportHeight),
          cur.rowHeight,
          cur.totalRows,
          cur.expandedRowIndex,
          cur.effectiveExpandedHeight,
        ) + 1
      const needUpdate =
        force ||
        existing.end > cur.totalRows ||
        existing.start >= existing.end ||
        Math.abs(existing.visibleStart - visibleStart) >= WINDOW_HYSTERESIS_ROWS ||
        Math.abs(existing.visibleEnd - Math.min(cur.totalRows, visibleEnd)) >=
          WINDOW_HYSTERESIS_ROWS ||
        (existing.start > 0 && visibleStart < existing.start + WINDOW_HYSTERESIS_ROWS) ||
        (existing.end < cur.totalRows && visibleEnd > existing.end - WINDOW_HYSTERESIS_ROWS)
      if (!needUpdate) return existing
      const next = computeVirtualRange(
        scrollTop,
        viewportHeight,
        cur.totalRows,
        cur.rowHeight,
        cur.expandedRowIndex,
        cur.effectiveExpandedHeight,
      )
      return next.start === existing.start &&
        next.end === existing.end &&
        next.visibleStart === existing.visibleStart &&
        next.visibleEnd === existing.visibleEnd
        ? existing
        : next
    })
  }, [])

  // Restore scroll position when returning from maximized view, or reset to 0 on repo/scope switch.
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    const height = scroller?.clientHeight || viewportHeightRef.current
    if (height > 0) viewportHeightRef.current = height

    if (prevViewKeyRef.current !== viewKey) {
      prevViewKeyRef.current = viewKey
      appliedInitialRef.current = viewKey
      if (scroller) scroller.scrollTop = 0
      onScrollTopChange?.(0)
      syncRange(0, height, true)
      return
    }

    if (scroller && appliedInitialRef.current !== viewKey && totalRows > 0) {
      appliedInitialRef.current = viewKey
      const maxScroll = Math.max(0, totalRows * rowHeight + effectiveExpandedHeight - height)
      const target = Math.max(0, Math.min(maxScroll, getInitialScrollTop?.() ?? 0))
      scroller.scrollTop = target
      syncRange(target, height, true)
      return
    }

    syncRange(scroller?.scrollTop ?? 0, height, true)
  }, [
    effectiveExpandedHeight,
    getInitialScrollTop,
    onScrollTopChange,
    rowHeight,
    syncRange,
    totalRows,
    viewKey,
  ])

  useEffect(() => {
    if (!scrollEl) return
    const measure = () => {
      const nextWidth = scrollEl.clientWidth
      if (nextWidth > 0) setViewportWidth((prev) => (prev === nextWidth ? prev : nextWidth))
      const nextHeight = scrollEl.clientHeight
      if (nextHeight <= 0) return
      viewportHeightRef.current = nextHeight
      syncRange(scrollEl.scrollTop, nextHeight)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(scrollEl)
    return () => observer.disconnect()
  }, [scrollEl, syncRange])

  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current)
    },
    [],
  )

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const scroller = scrollRef.current
      if (!scroller) return
      const height = scroller.clientHeight || viewportHeightRef.current
      if (height > 0) viewportHeightRef.current = height
      latestRef.current.onScrollTopChange?.(scroller.scrollTop)
      syncRange(scroller.scrollTop, height)

      const state = latestRef.current
      if (
        state.hasMore &&
        !state.loadingMore &&
        !state.loadMoreError &&
        scroller.scrollHeight - (scroller.scrollTop + height) <= LOAD_MORE_THRESHOLD_PX
      ) {
        state.loadMore()
      }
    })
  }, [syncRange])

  const scrollRowIntoView = useCallback(
    (index: number) => {
      const scroller = scrollRef.current
      if (!scroller || index < 0 || index >= totalRows) return
      const top = rowTopAt(index, rowHeight, expandedRowIndex, effectiveExpandedHeight)
      const bottom = top + rowHeight
      const viewTop = scroller.scrollTop
      const viewBottom = viewTop + scroller.clientHeight
      if (top < viewTop) {
        scroller.scrollTop = Math.max(0, top - rowHeight)
      } else if (bottom > viewBottom) {
        scroller.scrollTop = Math.max(0, bottom - scroller.clientHeight + rowHeight)
      }
      syncRange(scroller.scrollTop, scroller.clientHeight || viewportHeightRef.current, true)
    },
    [effectiveExpandedHeight, expandedRowIndex, rowHeight, syncRange, totalRows],
  )

  // Scroll the active search hit into view whenever the user steps through matches.
  useEffect(() => {
    if (!searchOpen || !activeMatchOid) return
    const idx = rowIndexByOid.get(activeMatchOid)
    if (idx !== undefined) scrollRowIntoView(idx)
  }, [activeMatchOid, activeMatchPosition, rowIndexByOid, scrollRowIntoView, searchOpen])

  const handleSelectCommit = useCallback(
    (oid: string) => {
      if (onSelectOid) {
        onSelectOid(expandedOid === oid ? null : oid)
        return
      }
      setExpandedState((prev) => ({
        key: viewKey,
        oid: prev.key === viewKey && prev.oid === oid ? null : oid,
      }))
    },
    [expandedOid, onSelectOid, viewKey],
  )

  const registerRowRef = useCallback((oid: string, el: HTMLButtonElement | null) => {
    if (el) rowRefs.current.set(oid, el)
    else rowRefs.current.delete(oid)
  }, [])

  const openCommitDiff = useCallback(
    (commit: BranchGraphCommit) => {
      void loadCommit(status.projectPath, commit.oid).then(
        (details) => {
          const first = details.files[0]
          if (!first) {
            toast(t('pane.history.noChangedFiles'), undefined, { tone: 'info' })
            return
          }
          openChangeDiff(status, first, commit.oid, {
            preview: true,
            fromPanel: true,
            ...(panelProjectPath ? { panelProjectPath } : {}),
          })
        },
        (error: unknown) => {
          toast(errorMessage(error), undefined, { tone: 'warning' })
        },
      )
    },
    [panelProjectPath, status, t],
  )

  const compareCommitWithWorkingTree = useCallback(
    (commit: BranchGraphCommit) => {
      void host('git.compareWorkingTree', {
        projectPath: status.projectPath,
        oid: commit.oid,
      }).then(
        (files) => {
          const first = files[0]
          if (!first) {
            toast(t('pane.history.noWorkingTreeDiff'), undefined, { tone: 'info' })
            return
          }
          openChangeDiff(status, first, commit.oid, {
            preview: true,
            fromPanel: true,
            toWorkingTree: true,
            ...(panelProjectPath ? { panelProjectPath } : {}),
          })
        },
        (error: unknown) => {
          toast(errorMessage(error), undefined, { tone: 'warning' })
        },
      )
    },
    [panelProjectPath, status, t],
  )

  const handleOpenCommitContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>, commit: BranchGraphCommit) => {
      if (onCommitContextMenu) {
        onCommitContextMenu(event, commit)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      setMenuState({
        commit,
        anchor: pointAnchor(event.clientX, event.clientY),
        fromPoint: true,
      })
      setMenuOpen(true)
    },
    [onCommitContextMenu],
  )

  const handleOpenCommitRowMenu = useCallback((anchor: HTMLElement, commit: BranchGraphCommit) => {
    setMenuState({ commit, anchor, fromPoint: false })
    setMenuOpen(true)
  }, [])

  const handleCreateBranchFromCommit = useCallback(
    (commit: BranchGraphCommit) => {
      const anchor = rowRefs.current.get(commit.oid) ?? menuState?.anchor ?? null
      setBranchFromState({
        commit: { oid: commit.oid, shortOid: commit.shortOid, subject: commit.subject },
        anchor,
      })
    },
    [menuState?.anchor],
  )

  const handleCreateTagOnCommit = useCallback(
    (commit: BranchGraphCommit) => {
      openGitDialog(status.projectPath, {
        kind: 'createTag',
        oid: commit.oid,
        shortOid: commit.shortOid,
        subject: commit.subject,
      })
    },
    [status.projectPath],
  )

  const handleCherryPick = useCallback(
    (commit: BranchGraphCommit) => {
      void executeCherryPick(status, commit, { onConflict: onOpenChanges })
    },
    [onOpenChanges, status],
  )

  const handleRevert = useCallback(
    (commit: BranchGraphCommit) => {
      void executeRevert(status, commit, { onConflict: onOpenChanges })
    },
    [onOpenChanges, status],
  )

  const handleCopyCommitId = useCallback((commit: BranchGraphCommit) => {
    void copyOrTell(commit.oid)
  }, [])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        onOpenSearch?.()
        return
      }
      if (event.key === 'Escape') {
        if (searchOpen) {
          event.preventDefault()
          onCloseSearch?.()
          return
        }
        if (activeExpandedOid !== null) {
          event.preventDefault()
          if (onSelectOid) onSelectOid(null)
          else setExpandedState({ key: viewKey, oid: null })
        }
        return
      }
      const inDetails =
        event.target instanceof Element && event.target.closest('[data-history-details]') !== null
      if (!inDetails) {
        const targetRow =
          event.target instanceof Element ? event.target.closest('[data-history-row]') : null
        const focusedOid = targetRow?.getAttribute('data-history-row') ?? null
        const focusedCommit =
          focusedOid && focusedOid !== HISTORY_WIP_OID
            ? (graph.commitsByOid.get(focusedOid) ?? null)
            : null
        if (
          focusedCommit &&
          event.key === 'Enter' &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          event.target instanceof Element &&
          !event.target.closest('[data-history-row-more]')
        ) {
          event.preventDefault()
          openCommitDiff(focusedCommit)
          return
        }
        if (
          focusedCommit &&
          isMod(event) &&
          !event.shiftKey &&
          !event.altKey &&
          event.key.toLowerCase() === 'c' &&
          !window.getSelection()?.toString()
        ) {
          event.preventDefault()
          void copyOrTell(focusedCommit.oid)
          return
        }
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      // Let nested file rows inside expanded details move with their own list keys.
      if (inDetails) return
      const targetRow =
        event.target instanceof Element ? event.target.closest('[data-history-row]') : null
      const currentOid = targetRow?.getAttribute('data-history-row') ?? null
      const currentIndex = currentOid ? (rowIndexByOid.get(currentOid) ?? -1) : -1
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const nextIndex = Math.max(0, Math.min(totalRows - 1, currentIndex + delta))
      if (nextIndex === currentIndex || nextIndex < 0 || nextIndex >= totalRows) return
      event.preventDefault()
      scrollRowIntoView(nextIndex)
      const nextOid = rows[nextIndex]!.oid
      requestAnimationFrame(() => {
        rowRefs.current.get(nextOid)?.focus({ preventScroll: true })
      })
    },
    [
      activeExpandedOid,
      onCloseSearch,
      onOpenSearch,
      onSelectOid,
      graph.commitsByOid,
      openCommitDiff,
      rowIndexByOid,
      rows,
      scrollRowIntoView,
      searchOpen,
      totalRows,
      viewKey,
    ],
  )

  const isOnRemote = useCallback(
    (oid: string) => {
      const entry = graph.commitsByOid.get(oid)
      return entry?.onRemote !== false
    },
    [graph.commitsByOid],
  )

  if (filterStatus) {
    return (
      <HistoryFilterEmptyState
        kind={filterStatus}
        hasPickaxe={filterHasPickaxe}
        onStop={onStopFilter}
        onRetry={onRetryFilter}
        onClear={onClearFilter}
      />
    )
  }

  if (graph.loading && graph.commits.length === 0) {
    return (
      <div className="flex flex-1 flex-col gap-1 px-2 py-1.5" aria-busy="true">
        {Array.from({ length: 12 }, (_, idx) => (
          <Skeleton key={idx} className="h-(--git-row-height) w-full rounded-(--git-row-radius)" />
        ))}
      </div>
    )
  }

  if (graph.error && graph.commits.length === 0) {
    return (
      <div className="grid flex-1 place-items-center content-center gap-2 px-6 py-10 text-center">
        <span className="text-control font-medium text-secondary">
          {t('pane.history.loadFailed')}
        </span>
        <span className="max-w-72 text-small text-tertiary">{graph.error.split('\n')[0]}</span>
        <div className="mt-1 flex items-center gap-2">
          <GitButton inRow label={t('pane.changes.retry')} onClick={graph.refresh} />
          {graph.filtered && onClearFilter && (
            <GitButton inRow label={t('pane.history.filter.clear')} onClick={onClearFilter} />
          )}
        </div>
      </div>
    )
  }

  // Empty repository: one line, without an empty graph.
  if (graph.loaded && graph.commits.length === 0) {
    if (graph.filtered) {
      return <HistoryFilterEmptyState kind="no-matches" onClear={onClearFilter} />
    }
    return (
      <div
        data-history-empty=""
        className="grid flex-1 place-items-center content-center px-6 py-10 text-center"
      >
        <span className="text-control font-medium text-secondary">{t('pane.history.empty')}</span>
      </div>
    )
  }

  const fadeActive = fadeMatchOids !== null
  const laneCount =
    scope === 'branch'
      ? 1
      : Math.min(HISTORY_GRAPH_MAX_SIDE_LANES, Math.max(1, graph.layout.maxLanes))
  const graphWidth = hideGraph ? 8 * scale : historyGraphColumnMetrics(laneCount).width * scale
  const totalHeight = totalRows * rowHeight + effectiveExpandedHeight
  const clampedStart = Math.min(range.start, totalRows)
  const clampedEnd = Math.min(range.end, totalRows)
  const expandedCommit =
    activeExpandedOid !== null ? (graph.commitsByOid.get(activeExpandedOid) ?? null) : null
  const showDefaultRowAuthors =
    !renderRowAuthor && viewportWidth >= WIDE_ROW_AUTHOR_MIN_WIDTH * scale
  const isGitHubRepo = Boolean(
    status.remote?.github || (status.push?.kind === 'remote' && status.push.github),
  )

  return (
    <div
      ref={bindScrollRef}
      onScroll={handleScroll}
      onKeyDown={handleKeyDown}
      data-history-pane={status.projectPath}
      data-history-scope-view={scope}
      className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-1.5 py-1"
    >
      <div
        ref={listRef}
        role="listbox"
        aria-label={t('pane.history.listLabel')}
        style={{ height: totalHeight }}
        className="kg-list w-full"
      >
        {!hideGraph && (
          <HistoryGraphColumn
            rows={rows}
            isOnRemote={isOnRemote}
            laneCount={laneCount}
            startIndex={clampedStart}
            endIndex={clampedEnd}
            headOid={graph.headOid}
            hasMore={graph.hasMore}
            baseRowHeight={GIT_ROW_HEIGHT}
            expandedRowIndex={expandedRowIndex}
            expandedHeight={effectiveExpandedHeight}
          />
        )}

        {rows.slice(clampedStart, clampedEnd).map((rowLayout, offset) => {
          const index = clampedStart + offset
          const top = rowTopAt(index, rowHeight, expandedRowIndex, effectiveExpandedHeight)
          const rowStyle = {
            position: 'absolute' as const,
            top: 0,
            left: 0,
            right: 0,
            transform: `translate3d(0, ${top}px, 0)`,
          }

          if (rowLayout.isWip || rowLayout.oid === HISTORY_WIP_OID) {
            return (
              <HistoryWipRow
                key={HISTORY_WIP_OID}
                label={t('pane.history.uncommittedChanges')}
                graphWidth={graphWidth}
                totalCount={totalRows}
                dimmed={fadeActive}
                style={rowStyle}
                registerRowRef={registerRowRef}
                onOpenChanges={onOpenChanges}
              />
            )
          }

          const commit = graph.commitsByOid.get(rowLayout.oid)
          if (!commit) return null
          const isMatched = !fadeActive || fadeMatchOids.has(commit.oid)
          const isActiveMatch = fadeActive && activeMatchOid === commit.oid
          const isSelected = activeExpandedOid === commit.oid || isActiveMatch
          const offBranch = graph.headAncestors !== null && !graph.headAncestors.has(commit.oid)
          const inView = index >= range.visibleStart && index < range.visibleEnd
          const rowAuthorSlot = renderRowAuthor ? (
            renderRowAuthor(commit)
          ) : showDefaultRowAuthors ? (
            <CommitAuthors
              people={commitPeople(commit)}
              size={18}
              mode="list"
              projectPath={status.projectPath}
              commitOid={commit.oid}
              onRemote={commit.onRemote}
              isGitHubRepo={isGitHubRepo}
              lookupActive={inView}
              className="w-[calc(124px*var(--ui-scale))] shrink-0 text-small text-tertiary"
            />
          ) : undefined

          return (
            <HistoryCommitRow
              key={commit.oid}
              commit={commit}
              rowIndex={index}
              totalCount={totalRows}
              graphWidth={graphWidth}
              scope={scope}
              remotes={graph.remotes}
              selected={isSelected}
              expanded={activeExpandedOid === commit.oid}
              offBranch={offBranch}
              dimmed={fadeActive && !isMatched}
              activeMatch={isActiveMatch}
              language={i18n.language}
              authorSlot={rowAuthorSlot}
              actionsOpen={menuOpen && menuState?.commit.oid === commit.oid}
              moreLabel={t('pane.history.commitActions')}
              style={rowStyle}
              registerRowRef={registerRowRef}
              onSelect={handleSelectCommit}
              onContextMenu={handleOpenCommitContextMenu}
              onOpenMenu={onCommitContextMenu ? undefined : handleOpenCommitRowMenu}
            />
          )
        })}

        {expandedCommit && expandedRowIndex >= clampedStart && expandedRowIndex < clampedEnd && (
          <HistoryCommitDetails
            key={`details:${expandedCommit.oid}`}
            projectPath={status.projectPath}
            panelProjectPath={panelProjectPath}
            status={status}
            commit={expandedCommit}
            graphWidth={graphWidth}
            variant="inline"
            authorSlot={renderDetailsAuthor?.(expandedCommit)}
            onHeightChange={setExpandedHeight}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              transform: `translate3d(0, ${rowTopAt(expandedRowIndex, rowHeight, expandedRowIndex, effectiveExpandedHeight) + rowHeight}px, 0)`,
            }}
          />
        )}
      </div>

      {(graph.loadingMore || graph.loadMoreError || graph.hasMore) && (
        <div className="flex items-center justify-center py-2 text-caption text-tertiary">
          {graph.loadingMore ? (
            <span className="inline-flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5">
                <Spinner className="size-3" />
                <span>{t('pane.history.loadingMore')}</span>
              </span>
              {graph.filtered && (
                <Button variant="quiet" size="xs" onClick={graph.stop}>
                  {t('pane.history.filter.stop')}
                </Button>
              )}
            </span>
          ) : graph.loadMoreError ? (
            <Button variant="quiet" size="xs" onClick={graph.loadMore}>
              {t('pane.changes.retry')}
            </Button>
          ) : (
            <Button variant="quiet" size="xs" onClick={graph.loadMore}>
              {t('pane.history.loadMore')}
            </Button>
          )}
        </div>
      )}

      {menuState && (
        <GitContextMenu
          open={menuOpen}
          anchor={menuState.anchor}
          fromPoint={menuState.fromPoint}
          align={menuState.fromPoint ? 'start' : 'end'}
          className="w-60"
          onOpenChange={setMenuOpen}
          onClosed={() => setMenuState(null)}
        >
          <CommitContextMenuItems
            commit={graph.commitsByOid.get(menuState.commit.oid) ?? menuState.commit}
            status={status}
            scope={scope}
            headAncestors={graph.headAncestors}
            running={running}
            onOpenDiff={openCommitDiff}
            onCompareWorkingTree={compareCommitWithWorkingTree}
            onCreateBranch={handleCreateBranchFromCommit}
            onCreateTag={handleCreateTagOnCommit}
            onCherryPick={handleCherryPick}
            onRevert={handleRevert}
            onCopyId={handleCopyCommitId}
          />
        </GitContextMenu>
      )}

      <BranchSwitcherPopover
        status={status}
        open={branchFromState !== null}
        anchor={branchFromState?.anchor ?? null}
        initialMode={
          branchFromState
            ? { kind: 'create', fromCommit: branchFromState.commit, standalone: true }
            : undefined
        }
        side="bottom"
        align="start"
        sideOffset={4}
        onOpenChange={(next) => {
          if (!next) setBranchFromState(null)
        }}
      />
    </div>
  )
}
