import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react'
import { ArrowDown01Icon, ArrowUp01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BranchGraphCommit, GitStatus } from '@shared/git'
import {
  HISTORY_WIP_OID,
  historyGraphColumnMetrics,
  type HistoryScope,
} from '@shared/git-history-graph'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { commitTableTime, fullTime } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { useUiScale } from '@renderer/lib/ui-scale'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { executeCherryPick, executeRevert } from '@renderer/stores/git-commit-actions'
import { openChangeDiff } from '../open-change-diff'
import {
  DEFAULT_HISTORY_SORT,
  HISTORY_COLUMN_BOUNDS,
  moveHistoryColumn,
  restoreHistoryTableDefaults,
  setHistoryColumnWidth,
  setHistoryShowGraph,
  toggleHistoryColumn,
  type HistoryResizableColumnId,
  type HistoryTableColumnId,
  type HistoryTableSort,
  type MaximizedGitPrefs,
} from '../pane/maximized-prefs'
import { GitButton } from '../parts/button'
import { GitContextMenu } from '../parts/context-menu'
import {
  focusListRowIfFree,
  pointAnchor as menuPointAnchor,
  type GitContextMenuAnchor,
} from '../parts/context-menu-anchor'
import { LineCounts } from '../parts/counts'
import { GIT_ROW_HEIGHT, gitVirtualRowsGlide } from '../parts/list-rows'
import {
  extendListSelection,
  orderedSelection,
  selectForContextMenu,
  singleListSelection,
  toggleListSelection,
  type ListSelectionState,
} from '../parts/list-selection'
import { GIT_MENU_CLASS } from '../parts/menu'
import { BranchSwitcherPopover, type BranchFromCommit } from '../switcher'
import { loadCommit } from '../use-git-data'
import { CommitAuthors } from './commit-authors'
import { commitPeople } from './commit-authors-model'
import { CommitContextMenuItems } from './commit-menu'
import { HistoryCommitRow, HistoryWipRow } from './history-commit-row'
import { HistoryFilterEmptyState } from './history-filter-field'
import { HistoryGraphColumn } from './history-graph-column'
import { HistoryTableScrollbar } from './history-table-scrollbar'
import type { HistoryGraphData } from './use-history-graph'

const DEFAULT_VIEWPORT_HEIGHT = 480
const OVERSCAN_ROWS = 18
const WINDOW_HYSTERESIS_ROWS = 5
const LOAD_MORE_THRESHOLD_PX = 280
const SUBJECT_PLAIN_PAD_PX = 10

interface VirtualRange {
  start: number
  end: number
  visibleStart: number
  visibleEnd: number
}

const EMPTY_RANGE: VirtualRange = { start: 0, end: 0, visibleStart: 0, visibleEnd: 0 }

function computeVirtualRange(
  scrollTop: number,
  viewportHeight: number,
  totalRows: number,
  rowHeight: number,
): VirtualRange {
  if (totalRows <= 0) return EMPTY_RANGE
  const effectiveHeight = Math.max(rowHeight, viewportHeight)
  const visibleStart = Math.max(0, Math.min(totalRows - 1, Math.floor(scrollTop / rowHeight)))
  const visibleEnd = Math.min(
    totalRows,
    Math.max(visibleStart + 1, Math.floor((scrollTop + effectiveHeight) / rowHeight) + 1),
  )
  return {
    start: Math.max(0, visibleStart - OVERSCAN_ROWS),
    end: Math.min(totalRows, visibleEnd + OVERSCAN_ROWS),
    visibleStart,
    visibleEnd,
  }
}

function compareCommits(
  a: BranchGraphCommit,
  b: BranchGraphCommit,
  sort: HistoryTableSort,
): number {
  const dir = sort.direction === 'asc' ? 1 : -1
  let cmp = 0
  switch (sort.column) {
    case 'time':
      cmp = a.authoredAt - b.authoredAt
      break
    case 'subject':
      cmp = a.subject.localeCompare(b.subject, undefined, { sensitivity: 'base' })
      break
    case 'author':
      cmp = a.authorName.localeCompare(b.authorName, undefined, { sensitivity: 'base' })
      break
    case 'id':
      cmp = a.oid.localeCompare(b.oid)
      break
    case 'changes': {
      const totalA = (a.insertions ?? -1) + (a.deletions ?? 0)
      const totalB = (b.insertions ?? -1) + (b.deletions ?? 0)
      cmp = totalA - totalB
      break
    }
  }
  if (cmp !== 0) return cmp * dir
  return b.authoredAt - a.authoredAt || a.oid.localeCompare(b.oid)
}

type VirtualAnchor = { getBoundingClientRect: () => DOMRect }

function pointAnchor(x: number, y: number): VirtualAnchor {
  return { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) }
}

function clampWidth(col: HistoryResizableColumnId, value: number): number {
  const bounds = HISTORY_COLUMN_BOUNDS[col]
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(value)))
}

export interface HistoryTableProps {
  status: GitStatus
  panelProjectPath?: string
  scope: HistoryScope
  graph: HistoryGraphData
  onClearFilter?: () => void
  prefs: MaximizedGitPrefs
  sort: HistoryTableSort
  onSortChange: (next: HistoryTableSort) => void
  selection: ListSelectionState
  onSelectionChange: (next: ListSelectionState) => void
  getInitialScrollTop: () => number
  onScrollTopChange: (scrollTop: number) => void
  onOpenChanges: () => void
  onFocusSearch: () => void
  onCommitContextMenu?: (event: MouseEvent<HTMLElement>, commit: BranchGraphCommit) => void
  /** Resets scroll to 0 when the source identity changes (excluding maximize/restore toggles). */
  sourceKey: string
}

/**
 * Full-bleed virtualized commit table for maximized History: 24 px sortable/resizable/reorderable
 * headers with right-click column picker, 26 px zebra-striped rows, unbounded SVG branch graph
 * (hidden while sorted by anything other than default time order), multi-commit selection, and
 * 5,000+ commit smoothness.
 */
export function HistoryTable({
  status,
  panelProjectPath,
  scope,
  graph,
  onClearFilter,
  prefs,
  sort,
  onSortChange,
  selection,
  onSelectionChange,
  getInitialScrollTop,
  onScrollTopChange,
  onOpenChanges,
  onFocusSearch,
  onCommitContextMenu,
  sourceKey,
}: HistoryTableProps) {
  const { t, i18n } = useTranslation('git')
  const scale = useUiScale()
  const rowHeight = GIT_ROW_HEIGHT * scale

  const tableRootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)
  const bindScrollRef = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el
    setScrollEl(el)
  }, [])
  const listRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  const viewportHeightRef = useRef(DEFAULT_VIEWPORT_HEIGHT)
  const scrollRafRef = useRef<number | null>(null)
  const appliedInitialRef = useRef<string | null>(null)
  const prevSourceKeyRef = useRef(sourceKey)

  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const [headerMenuAnchor, setHeaderMenuAnchor] = useState<VirtualAnchor | null>(null)
  const [commitMenuOpen, setCommitMenuOpen] = useState(false)
  const [commitMenuState, setCommitMenuState] = useState<{
    commits: BranchGraphCommit[]
    anchor: GitContextMenuAnchor
  } | null>(null)
  const [branchFromState, setBranchFromState] = useState<{
    commit: BranchFromCommit
    anchor: GitContextMenuAnchor | null
  } | null>(null)
  const [resizingCol, setResizingCol] = useState<HistoryResizableColumnId | null>(null)
  const [draggingCol, setDraggingCol] = useState<HistoryTableColumnId | null>(null)
  const [dropTarget, setDropTarget] = useState<{
    col: HistoryTableColumnId
    side: 'before' | 'after'
  } | null>(null)

  const isDefaultTimeSort = sort.column === 'time' && sort.direction === 'desc'
  const showGraphNow = prefs.showGraph && isDefaultTimeSort && !graph.filtered

  const orderedColumns = useMemo(() => {
    const visible = new Set(prefs.visibleColumns)
    return prefs.columnOrder.filter((col) => col === 'subject' || visible.has(col))
  }, [prefs.columnOrder, prefs.visibleColumns])

  const orderByCol = useMemo(() => {
    const map = new Map<HistoryTableColumnId, number>()
    orderedColumns.forEach((col, index) => map.set(col, index))
    return map
  }, [orderedColumns])

  // Track live column widths during drag in a ref for zero-re-render 120 fps resizing.
  const liveWidthsRef = useRef(prefs.columnWidths)
  useLayoutEffect(() => {
    liveWidthsRef.current = prefs.columnWidths
    const el = tableRootRef.current
    if (!el) return
    el.style.setProperty('--kg-col-author', `${prefs.columnWidths.author * scale}px`)
    el.style.setProperty('--kg-col-time', `${prefs.columnWidths.time * scale}px`)
    el.style.setProperty('--kg-col-id', `${prefs.columnWidths.id * scale}px`)
    el.style.setProperty('--kg-col-changes', `${prefs.columnWidths.changes * scale}px`)
  }, [prefs.columnWidths, scale])

  const graphLeftOffset = useMemo(() => {
    const subjectIndex = orderedColumns.indexOf('subject')
    if (subjectIndex <= 0) return 0
    let sum = 0
    for (let i = 0; i < subjectIndex; i++) {
      const col = orderedColumns[i]!
      if (col !== 'subject') sum += prefs.columnWidths[col]
    }
    return sum * scale
  }, [orderedColumns, prefs.columnWidths, scale])

  const sortedCommits = useMemo(() => {
    if (isDefaultTimeSort) return graph.commits
    return [...graph.commits].sort((a, b) => compareCommits(a, b, sort))
  }, [graph.commits, isDefaultTimeSort, sort])

  const displayRows = useMemo(() => {
    if (isDefaultTimeSort) return graph.layout.rows
    return sortedCommits.map((commit, row) => ({
      oid: commit.oid,
      row,
      isWip: false,
    }))
  }, [graph.layout.rows, isDefaultTimeSort, sortedCommits])

  const totalRows = displayRows.length

  const selectableOids = useMemo(
    () =>
      displayRows.filter((row) => !row.isWip && row.oid !== HISTORY_WIP_OID).map((row) => row.oid),
    [displayRows],
  )

  const selectedCommits = useMemo(
    () => orderedSelection(graph.commits, (commit) => commit.oid, selection.selected),
    [graph.commits, selection.selected],
  )

  const rowIndexByOid = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < displayRows.length; i++) map.set(displayRows[i]!.oid, i)
    return map
  }, [displayRows])

  const [range, setRange] = useState<VirtualRange>(() =>
    computeVirtualRange(0, DEFAULT_VIEWPORT_HEIGHT, totalRows, rowHeight),
  )

  const latestRef = useRef({
    totalRows,
    rowHeight,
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
      hasMore: graph.hasMore,
      loadingMore: graph.loadingMore,
      loadMoreError: graph.loadMoreError,
      loadMore: graph.loadMore,
      onScrollTopChange,
    }
  }, [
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
      if (cur.totalRows <= 0) {
        return existing.start === 0 && existing.end === 0 ? existing : EMPTY_RANGE
      }
      const next = computeVirtualRange(scrollTop, viewportHeight, cur.totalRows, cur.rowHeight)
      const needUpdate =
        force ||
        existing.end > cur.totalRows ||
        existing.start >= existing.end ||
        Math.abs(existing.visibleStart - next.visibleStart) >= WINDOW_HYSTERESIS_ROWS ||
        Math.abs(existing.visibleEnd - next.visibleEnd) >= WINDOW_HYSTERESIS_ROWS ||
        (existing.start > 0 && next.visibleStart < existing.start + WINDOW_HYSTERESIS_ROWS) ||
        (existing.end < cur.totalRows && next.visibleEnd > existing.end - WINDOW_HYSTERESIS_ROWS)
      if (!needUpdate) return existing
      return next.start === existing.start &&
        next.end === existing.end &&
        next.visibleStart === existing.visibleStart &&
        next.visibleEnd === existing.visibleEnd
        ? existing
        : next
    })
  }, [])

  // Restore scroll position on mount / maximize, or reset to top when the user switches source.
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const height = scroller.clientHeight || viewportHeightRef.current
    if (height > 0) viewportHeightRef.current = height

    if (prevSourceKeyRef.current !== sourceKey) {
      prevSourceKeyRef.current = sourceKey
      appliedInitialRef.current = sourceKey
      scroller.scrollTop = 0
      onScrollTopChange(0)
      syncRange(0, height, true)
      return
    }

    if (appliedInitialRef.current !== sourceKey && totalRows > 0) {
      appliedInitialRef.current = sourceKey
      const maxScroll = Math.max(0, totalRows * rowHeight - height)
      const target = Math.max(0, Math.min(maxScroll, getInitialScrollTop()))
      scroller.scrollTop = target
      syncRange(target, height, true)
      return
    }

    syncRange(scroller.scrollTop, height, true)
  }, [getInitialScrollTop, onScrollTopChange, rowHeight, sourceKey, syncRange, totalRows])

  useEffect(() => {
    if (!scrollEl) return
    const measure = () => {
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
      latestRef.current.onScrollTopChange(scroller.scrollTop)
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
      const top = index * rowHeight
      const bottom = top + rowHeight
      const viewTop = scroller.scrollTop
      const viewBottom = viewTop + scroller.clientHeight
      if (top < viewTop) {
        scroller.scrollTop = Math.max(0, top - rowHeight)
      } else if (bottom > viewBottom) {
        scroller.scrollTop = Math.max(0, bottom - scroller.clientHeight + rowHeight)
      }
      onScrollTopChange(scroller.scrollTop)
      syncRange(scroller.scrollTop, scroller.clientHeight || viewportHeightRef.current, true)
    },
    [onScrollTopChange, rowHeight, syncRange, totalRows],
  )

  const registerRowRef = useCallback((oid: string, el: HTMLButtonElement | null) => {
    if (el) rowRefs.current.set(oid, el)
    else rowRefs.current.delete(oid)
  }, [])

  const focusableOid = useMemo(() => {
    if (selection.focus && rowIndexByOid.has(selection.focus)) return selection.focus
    for (const oid of selection.selected) {
      if (rowIndexByOid.has(oid)) return oid
    }
    return displayRows[0]?.oid ?? null
  }, [displayRows, rowIndexByOid, selection.focus, selection.selected])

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

  const compareFirstAndLast = useCallback(
    (commits: readonly BranchGraphCommit[]) => {
      if (commits.length < 2) return
      const newest = commits[0]!
      const oldest = commits[commits.length - 1]!
      void host('git.compareCommits', {
        projectPath: status.projectPath,
        base: oldest.oid,
        head: newest.oid,
      }).then(
        (files) => {
          const first = files[0]
          if (!first) {
            toast(t('pane.history.noCommitsDiff'), undefined, { tone: 'info' })
            return
          }
          openChangeDiff(status, first, newest.oid, {
            preview: true,
            fromPanel: true,
            baseRef: oldest.oid,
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

  const handleCopyCommitIds = useCallback((commits: readonly BranchGraphCommit[]) => {
    if (commits.length === 0) return
    void copyOrTell(commits.map((commit) => commit.oid).join('\n'))
  }, [])

  const handleSelectRow = useCallback(
    (oid: string, event?: MouseEvent<HTMLButtonElement>) => {
      if (event?.shiftKey) {
        onSelectionChange(
          extendListSelection(selection, selectableOids, oid, {
            additive: isMod(event),
            fallbackAnchor: focusableOid,
          }),
        )
        rowRefs.current.get(oid)?.focus({ preventScroll: true })
        return
      }
      if (event && isMod(event)) {
        onSelectionChange(toggleListSelection(selection, oid))
        rowRefs.current.get(oid)?.focus({ preventScroll: true })
        return
      }
      onSelectionChange(singleListSelection(oid))
    },
    [focusableOid, onSelectionChange, selectableOids, selection],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        onFocusSearch()
        return
      }
      if (event.key === 'Escape' && selectedCommits.length > 1) {
        event.preventDefault()
        onSelectionChange(singleListSelection(selection.focus ?? selectedCommits[0]!.oid))
        return
      }

      const targetRow =
        event.target instanceof Element ? event.target.closest('[data-history-row]') : null
      const currentOid = targetRow?.getAttribute('data-history-row') ?? focusableOid
      const focusedCommit =
        currentOid && currentOid !== HISTORY_WIP_OID
          ? (graph.commitsByOid.get(currentOid) ?? null)
          : null

      if (
        event.key === 'Enter' &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey
      ) {
        if (selectedCommits.length > 1) {
          event.preventDefault()
          compareFirstAndLast(selectedCommits)
          return
        }
        if (focusedCommit) {
          event.preventDefault()
          openCommitDiff(focusedCommit)
          return
        }
      }
      if (
        isMod(event) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'c' &&
        !window.getSelection()?.toString()
      ) {
        if (selectedCommits.length > 1) {
          event.preventDefault()
          handleCopyCommitIds(selectedCommits)
          return
        }
        if (focusedCommit) {
          event.preventDefault()
          void copyOrTell(focusedCommit.oid)
          return
        }
      }

      if (event.altKey || event.metaKey || event.ctrlKey) return
      if (
        event.key !== 'ArrowDown' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'Home' &&
        event.key !== 'End' &&
        event.key !== 'PageDown' &&
        event.key !== 'PageUp'
      ) {
        return
      }

      const currentIndex = currentOid ? (rowIndexByOid.get(currentOid) ?? 0) : 0
      const pageStep = Math.max(
        1,
        Math.floor((scrollRef.current?.clientHeight || DEFAULT_VIEWPORT_HEIGHT) / rowHeight) - 1,
      )
      const firstCommitIndex =
        displayRows[0]?.isWip || displayRows[0]?.oid === HISTORY_WIP_OID ? 1 : 0
      const minIndex = event.shiftKey ? firstCommitIndex : 0
      let nextIndex = currentIndex
      if (event.key === 'ArrowDown') nextIndex = Math.min(totalRows - 1, currentIndex + 1)
      else if (event.key === 'ArrowUp') nextIndex = Math.max(minIndex, currentIndex - 1)
      else if (event.key === 'Home') nextIndex = minIndex
      else if (event.key === 'End') nextIndex = totalRows - 1
      else if (event.key === 'PageDown')
        nextIndex = Math.min(totalRows - 1, currentIndex + pageStep)
      else if (event.key === 'PageUp') nextIndex = Math.max(minIndex, currentIndex - pageStep)

      if (nextIndex < 0 || nextIndex >= totalRows || nextIndex === currentIndex) return
      event.preventDefault()
      const nextOid = displayRows[nextIndex]!.oid
      if (nextOid !== HISTORY_WIP_OID) {
        if (event.shiftKey) {
          const fallbackAnchor = currentOid && currentOid !== HISTORY_WIP_OID ? currentOid : nextOid
          onSelectionChange(
            extendListSelection(selection, selectableOids, nextOid, { fallbackAnchor }),
          )
        } else {
          onSelectionChange(singleListSelection(nextOid))
        }
      }
      scrollRowIntoView(nextIndex)
      requestAnimationFrame(() => {
        rowRefs.current.get(nextOid)?.focus({ preventScroll: true })
      })
    },
    [
      compareFirstAndLast,
      displayRows,
      focusableOid,
      graph.commitsByOid,
      handleCopyCommitIds,
      onFocusSearch,
      onSelectionChange,
      openCommitDiff,
      rowHeight,
      rowIndexByOid,
      scrollRowIntoView,
      selectableOids,
      selectedCommits,
      selection,
      totalRows,
    ],
  )

  const isOnRemote = useCallback(
    (oid: string) => graph.commitsByOid.get(oid)?.onRemote !== false,
    [graph.commitsByOid],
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

  const handleRowContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>, commit: BranchGraphCommit) => {
      if (onCommitContextMenu) {
        onCommitContextMenu(event, commit)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      const next = selectForContextMenu(selection, commit.oid)
      if (next !== selection) onSelectionChange(next)
      const list = orderedSelection(graph.commits, (item) => item.oid, next.selected)
      setCommitMenuState({
        commits: list.length > 0 ? list : [commit],
        anchor: menuPointAnchor(event.clientX, event.clientY),
      })
      setCommitMenuOpen(true)
    },
    [graph.commits, onCommitContextMenu, onSelectionChange, selection],
  )

  const handleCreateBranchFromCommit = useCallback(
    (commit: BranchGraphCommit) => {
      const anchor = rowRefs.current.get(commit.oid) ?? commitMenuState?.anchor ?? null
      setBranchFromState({
        commit: { oid: commit.oid, shortOid: commit.shortOid, subject: commit.subject },
        anchor,
      })
    },
    [commitMenuState?.anchor],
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
    (commits: readonly BranchGraphCommit[]) => {
      void executeCherryPick(status, commits, { onConflict: onOpenChanges })
    },
    [onOpenChanges, status],
  )

  const handleRevert = useCallback(
    (commits: readonly BranchGraphCommit[]) => {
      void executeRevert(status, commits, { onConflict: onOpenChanges })
    },
    [onOpenChanges, status],
  )

  const handleHeaderClick = useCallback(
    (col: HistoryTableColumnId) => {
      if (sort.column === col) {
        onSortChange({ column: col, direction: sort.direction === 'desc' ? 'asc' : 'desc' })
        return
      }
      const defaultDir = col === 'time' || col === 'changes' ? 'desc' : 'asc'
      onSortChange({ column: col, direction: defaultDir })
    },
    [onSortChange, sort],
  )

  const startColumnResize = useCallback(
    (event: PointerEvent<HTMLDivElement>, col: HistoryResizableColumnId, edge: 'prev' | 'next') => {
      if (event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      const handle = event.currentTarget
      handle.setPointerCapture(event.pointerId)
      const startX = event.clientX
      const startWidth = liveWidthsRef.current[col]
      let lastWidth = startWidth
      let moved = false
      setResizingCol(col)

      const onMove = (moveEvent: globalThis.PointerEvent) => {
        const rawDelta = (moveEvent.clientX - startX) / (scale > 0 ? scale : 1)
        const signedDelta = edge === 'next' ? -rawDelta : rawDelta
        const nextWidth = clampWidth(col, startWidth + signedDelta)
        if (nextWidth === lastWidth) return
        lastWidth = nextWidth
        moved = true
        liveWidthsRef.current = { ...liveWidthsRef.current, [col]: nextWidth }
        tableRootRef.current?.style.setProperty(`--kg-col-${col}`, `${nextWidth * scale}px`)
      }

      const onEnd = () => {
        handle.removeEventListener('pointermove', onMove)
        handle.removeEventListener('pointerup', onEnd)
        handle.removeEventListener('pointercancel', onEnd)
        setResizingCol(null)
        if (moved) setHistoryColumnWidth(col, lastWidth)
      }

      handle.addEventListener('pointermove', onMove)
      handle.addEventListener('pointerup', onEnd)
      handle.addEventListener('pointercancel', onEnd)
    },
    [scale],
  )

  const handleColumnDragStart = useCallback(
    (event: DragEvent<HTMLDivElement>, col: HistoryTableColumnId) => {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', col)
      setDraggingCol(col)
    },
    [],
  )

  const handleColumnDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>, col: HistoryTableColumnId) => {
      if (!draggingCol || draggingCol === col) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      const rect = event.currentTarget.getBoundingClientRect()
      const side: 'before' | 'after' =
        event.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
      setDropTarget((prev) => (prev?.col === col && prev.side === side ? prev : { col, side }))
    },
    [draggingCol],
  )

  const handleColumnDrop = useCallback(
    (event: DragEvent<HTMLDivElement>, col: HistoryTableColumnId) => {
      event.preventDefault()
      if (draggingCol && draggingCol !== col) {
        const side = dropTarget?.col === col ? dropTarget.side : 'before'
        moveHistoryColumn(draggingCol, col, side)
      }
      setDraggingCol(null)
      setDropTarget(null)
    },
    [draggingCol, dropTarget],
  )

  const handleColumnDragEnd = useCallback(() => {
    setDraggingCol(null)
    setDropTarget(null)
  }, [])

  if (graph.stopped) {
    return (
      <div data-git-col="commits" className="kg-table flex min-h-0 min-w-0 flex-1 flex-col">
        <HistoryFilterEmptyState kind="stopped" onRetry={graph.refresh} onClear={onClearFilter} />
      </div>
    )
  }

  if (
    graph.filtered &&
    (graph.slowLoading || (graph.loading && graph.hasPickaxe)) &&
    graph.commits.length === 0
  ) {
    return (
      <div data-git-col="commits" className="kg-table flex min-h-0 min-w-0 flex-1 flex-col">
        <HistoryFilterEmptyState
          kind="searching"
          hasPickaxe={graph.hasPickaxe}
          onStop={graph.stop}
        />
      </div>
    )
  }

  if (graph.loading && graph.commits.length === 0) {
    return (
      <div data-git-col="commits" className="kg-table flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="kg-table__head" />
        <div className="flex flex-1 flex-col gap-1 px-2 py-1.5" aria-busy="true">
          {Array.from({ length: 14 }, (_, idx) => (
            <Skeleton key={idx} className="h-(--git-row-height) w-full rounded-none" />
          ))}
        </div>
      </div>
    )
  }

  if (graph.error && graph.commits.length === 0) {
    return (
      <div
        data-git-col="commits"
        className="kg-table grid flex-1 place-items-center content-center gap-2 px-6 py-10 text-center"
      >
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

  if (graph.loaded && graph.commits.length === 0) {
    if (graph.filtered) {
      return (
        <div data-git-col="commits" className="kg-table flex min-h-0 min-w-0 flex-1 flex-col">
          <HistoryFilterEmptyState kind="no-matches" onClear={onClearFilter} />
        </div>
      )
    }
    return (
      <div
        data-git-col="commits"
        data-history-empty=""
        className="kg-table grid flex-1 place-items-center content-center px-6 py-10 text-center"
      >
        <span className="text-control font-medium text-secondary">{t('pane.history.empty')}</span>
      </div>
    )
  }

  const laneCount = scope === 'branch' ? 1 : Math.max(1, graph.layout.maxLanes)
  const graphWidth = showGraphNow
    ? historyGraphColumnMetrics(laneCount).width * scale
    : SUBJECT_PLAIN_PAD_PX * scale
  const totalHeight = totalRows * rowHeight
  const clampedStart = Math.min(range.start, totalRows)
  const clampedEnd = Math.min(range.end, totalRows)
  const isGitHubRepo = Boolean(
    status.remote?.github || (status.push?.kind === 'remote' && status.push.github),
  )

  const showAuthor = orderByCol.has('author')
  const showTime = orderByCol.has('time')
  const showId = orderByCol.has('id')
  const showChanges = orderByCol.has('changes')
  const subjectOrder = orderByCol.get('subject') ?? 0

  const columnLabel = (col: HistoryTableColumnId): string => {
    switch (col) {
      case 'subject':
        return t('pane.maximized.col.subject')
      case 'author':
        return t('pane.maximized.col.author')
      case 'time':
        return t('pane.maximized.col.time')
      case 'id':
        return t('pane.maximized.col.id')
      case 'changes':
        return t('pane.maximized.col.changes')
    }
  }

  const tableStyle = {
    '--kg-col-author': `${prefs.columnWidths.author * scale}px`,
    '--kg-col-time': `${prefs.columnWidths.time * scale}px`,
    '--kg-col-id': `${prefs.columnWidths.id * scale}px`,
    '--kg-col-changes': `${prefs.columnWidths.changes * scale}px`,
  } as CSSProperties

  return (
    <div
      ref={tableRootRef}
      data-git-col="commits"
      data-history-table=""
      style={tableStyle}
      className="kg-table flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div
        role="row"
        data-history-table-header=""
        onContextMenu={(event) => {
          event.preventDefault()
          setHeaderMenuAnchor(pointAnchor(event.clientX, event.clientY))
        }}
        className="kg-table__head"
      >
        {orderedColumns.map((col, idx) => {
          const isSorted = sort.column === col
          const prevCol = idx > 0 ? orderedColumns[idx - 1]! : null
          // Separator sits on the leading edge of columns after the first: resizes the left column
          // when it has an explicit width, or this column when the left column is flex-1 (`subject`).
          const sepTarget: { col: HistoryResizableColumnId; edge: 'prev' | 'next' } | null =
            prevCol === null
              ? null
              : prevCol !== 'subject'
                ? { col: prevCol, edge: 'prev' }
                : col !== 'subject'
                  ? { col, edge: 'next' }
                  : null
          const dropSide = dropTarget?.col === col ? dropTarget.side : undefined

          return (
            <div
              key={col}
              role="columnheader"
              aria-sort={
                isSorted ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'
              }
              draggable={resizingCol === null}
              onDragStart={(event) => handleColumnDragStart(event, col)}
              onDragOver={(event) => handleColumnDragOver(event, col)}
              onDrop={(event) => handleColumnDrop(event, col)}
              onDragEnd={handleColumnDragEnd}
              data-col={col}
              data-drop={dropSide}
              style={col === 'subject' ? { paddingInlineStart: graphWidth } : undefined}
              className={cn(
                'kg-table__th',
                col === 'subject' ? 'kg-table__th--subject' : `kg-table__th--${col}`,
                isSorted && 'kg-table__th--sorted',
                draggingCol === col && 'opacity-50',
              )}
            >
              {sepTarget && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('pane.maximized.resizeColumn', {
                    name: columnLabel(sepTarget.col),
                  })}
                  data-col-resizer={sepTarget.col}
                  data-dragging={resizingCol === sepTarget.col || undefined}
                  draggable={false}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                  }}
                  onDragStart={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                  }}
                  onPointerDown={(event) => startColumnResize(event, sepTarget.col, sepTarget.edge)}
                  onDoubleClick={(event) => {
                    event.stopPropagation()
                    setHistoryColumnWidth(
                      sepTarget.col,
                      HISTORY_COLUMN_BOUNDS[sepTarget.col].defaultWidth,
                    )
                  }}
                  className="kg-table__resize"
                />
              )}
              <button
                type="button"
                data-sort-col={col}
                onClick={() => handleHeaderClick(col)}
                className="kg-table__th-btn"
              >
                <span className="truncate">{columnLabel(col)}</span>
                {isSorted && (
                  <Glyph
                    icon={sort.direction === 'asc' ? ArrowUp01Icon : ArrowDown01Icon}
                    size={11}
                    className="shrink-0"
                  />
                )}
              </button>
            </div>
          )
        })}
      </div>

      {headerMenuAnchor && (
        <DropdownMenu
          open
          onOpenChange={(open) => {
            if (!open) setHeaderMenuAnchor(null)
          }}
        >
          <DropdownMenuContent
            anchor={headerMenuAnchor}
            side="bottom"
            align="start"
            className={cn(GIT_MENU_CLASS, 'w-48')}
          >
            <DropdownMenuCheckboxItem
              checked={prefs.showGraph}
              onCheckedChange={(checked) => setHistoryShowGraph(checked === true)}
            >
              {t('pane.maximized.col.graph')}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={showAuthor}
              onCheckedChange={(checked) => toggleHistoryColumn('author', checked === true)}
            >
              {t('pane.maximized.col.author')}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={showTime}
              onCheckedChange={(checked) => toggleHistoryColumn('time', checked === true)}
            >
              {t('pane.maximized.col.time')}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={showId}
              onCheckedChange={(checked) => toggleHistoryColumn('id', checked === true)}
            >
              {t('pane.maximized.col.id')}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={showChanges}
              onCheckedChange={(checked) => toggleHistoryColumn('changes', checked === true)}
            >
              {t('pane.maximized.col.changes')}
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                restoreHistoryTableDefaults()
                onSortChange(DEFAULT_HISTORY_SORT)
              }}
            >
              {t('pane.maximized.restoreDefaults')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      <div className="kg-table__scroll-wrap">
        <div
          ref={bindScrollRef}
          onScroll={handleScroll}
          onKeyDown={handleKeyDown}
          data-history-table-scroll=""
          className="kg-table__scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
        >
          <div
            ref={listRef}
            role="listbox"
            aria-multiselectable="true"
            aria-label={t('pane.history.listLabel')}
            data-menu-open={commitMenuOpen ? '' : undefined}
            style={{ height: totalHeight }}
            className="kg-list kg-table__list w-full"
          >
            {showGraphNow && (
              <HistoryGraphColumn
                rows={graph.layout.rows}
                isOnRemote={isOnRemote}
                laneCount={laneCount}
                startIndex={clampedStart}
                endIndex={clampedEnd}
                headOid={graph.headOid}
                hasMore={graph.hasMore}
                leftOffset={graphLeftOffset}
                baseRowHeight={GIT_ROW_HEIGHT}
              />
            )}

            {displayRows.slice(clampedStart, clampedEnd).map((rowLayout, offset) => {
              const index = clampedStart + offset
              const top = index * rowHeight
              const rowStyle: CSSProperties = {
                position: 'absolute',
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
                    dimmed={false}
                    variant="table"
                    subjectOrder={subjectOrder}
                    tabIndex={focusableOid === HISTORY_WIP_OID ? 0 : -1}
                    style={rowStyle}
                    registerRowRef={registerRowRef}
                    onOpenChanges={onOpenChanges}
                  />
                )
              }

              const commit = graph.commitsByOid.get(rowLayout.oid)
              if (!commit) return null
              const isSelected = selection.selected.has(commit.oid)
              const prevRow = index > 0 ? displayRows[index - 1] : null
              const nextRow = index + 1 < totalRows ? displayRows[index + 1] : null
              const selectedPrev =
                isSelected &&
                prevRow !== null &&
                !prevRow.isWip &&
                prevRow.oid !== HISTORY_WIP_OID &&
                selection.selected.has(prevRow.oid)
              const selectedNext =
                isSelected &&
                nextRow !== null &&
                !nextRow.isWip &&
                nextRow.oid !== HISTORY_WIP_OID &&
                selection.selected.has(nextRow.oid)
              const offBranch = graph.headAncestors !== null && !graph.headAncestors.has(commit.oid)
              const inView = index >= range.visibleStart && index < range.visibleEnd

              const trailingSlot = (
                <>
                  {showAuthor && (
                    <span
                      className="kg-table__cell kg-table__cell--author text-small text-tertiary"
                      style={{ order: orderByCol.get('author') }}
                    >
                      <CommitAuthors
                        people={commitPeople(commit)}
                        size={18}
                        mode="list"
                        projectPath={status.projectPath}
                        commitOid={commit.oid}
                        onRemote={commit.onRemote}
                        isGitHubRepo={isGitHubRepo}
                        lookupActive={inView}
                        className="w-full"
                      />
                    </span>
                  )}
                  {showTime && (
                    <TableCommitTime
                      authoredAt={commit.authoredAt}
                      language={i18n.language}
                      order={orderByCol.get('time') ?? 2}
                    />
                  )}
                  {showId && (
                    <span
                      className="kg-table__cell kg-table__cell--id font-mono text-code-sm text-tertiary tabular"
                      style={{ order: orderByCol.get('id') }}
                      title={commit.oid}
                    >
                      {commit.shortOid}
                    </span>
                  )}
                  {showChanges && (
                    <span
                      className="kg-table__cell kg-table__cell--changes justify-end"
                      style={{ order: orderByCol.get('changes') }}
                    >
                      <LineCounts
                        insertions={commit.insertions ?? null}
                        deletions={commit.deletions ?? null}
                        columns
                      />
                    </span>
                  )}
                </>
              )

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
                  selectedPrev={selectedPrev}
                  selectedNext={selectedNext}
                  offBranch={offBranch}
                  dimmed={false}
                  activeMatch={false}
                  language={i18n.language}
                  variant="table"
                  refPlacement="before-subject"
                  subjectOrder={subjectOrder}
                  striped={index % 2 === 1}
                  tabIndex={focusableOid === commit.oid ? 0 : -1}
                  trailingSlot={trailingSlot}
                  style={rowStyle}
                  registerRowRef={registerRowRef}
                  onSelect={handleSelectRow}
                  onContextMenu={handleRowContextMenu}
                />
              )
            })}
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
        </div>
        <HistoryTableScrollbar scrollEl={scrollEl} />
      </div>

      {commitMenuState && (
        <GitContextMenu
          open={commitMenuOpen}
          anchor={commitMenuState.anchor}
          fromPoint
          align="start"
          finalFocus={() =>
            focusListRowIfFree(
              () =>
                rowRefs.current.get(commitMenuState.commits[0]?.oid ?? '') ??
                (focusableOid ? rowRefs.current.get(focusableOid) : null),
            )
          }
          className="w-64"
          onOpenChange={setCommitMenuOpen}
          onClosed={() => setCommitMenuState(null)}
        >
          <CommitContextMenuItems
            commits={commitMenuState.commits.map(
              (commit) => graph.commitsByOid.get(commit.oid) ?? commit,
            )}
            status={status}
            scope={scope}
            headAncestors={graph.headAncestors}
            running={running}
            onOpenDiff={openCommitDiff}
            onCompareFirstAndLast={compareFirstAndLast}
            onCompareWorkingTree={compareCommitWithWorkingTree}
            onCreateBranch={handleCreateBranchFromCommit}
            onCreateTag={handleCreateTagOnCommit}
            onCherryPick={handleCherryPick}
            onRevert={handleRevert}
            onCopyIds={handleCopyCommitIds}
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

function TableCommitTime({
  authoredAt,
  language,
  order,
}: {
  authoredAt: number
  language: string
  order: number
}) {
  const relative = useClock((now) => {
    void language
    return commitTableTime(authoredAt, now)
  })
  const exact = useMemo(() => {
    void language
    return fullTime(authoredAt)
  }, [authoredAt, language])
  return (
    <span
      className="kg-table__cell kg-table__cell--time text-caption whitespace-nowrap text-tertiary tabular"
      style={{ order }}
      title={exact}
    >
      <span className="truncate">{relative}</span>
    </span>
  )
}
