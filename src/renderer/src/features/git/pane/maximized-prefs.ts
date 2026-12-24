// Persisted column widths, column order, visible columns, and split-pane sizes for the maximized
// Git pane. Stored in localStorage and broadcast across views in the same window.

import { useSyncExternalStore } from 'react'
import { readJson, writeJson } from '@renderer/lib/storage'

export type HistoryTableColumnId = 'subject' | 'author' | 'time' | 'id' | 'changes'
export type HistoryResizableColumnId = Exclude<HistoryTableColumnId, 'subject'>

export interface HistoryTableSort {
  column: HistoryTableColumnId
  direction: 'asc' | 'desc'
}

export const DEFAULT_HISTORY_SORT: HistoryTableSort = { column: 'time', direction: 'desc' }

export const ALL_HISTORY_COLUMNS: readonly HistoryTableColumnId[] = [
  'subject',
  'author',
  'time',
  'id',
  'changes',
]

export const HISTORY_COLUMN_BOUNDS: Record<
  HistoryResizableColumnId,
  { defaultWidth: number; min: number; max: number }
> = {
  author: { defaultWidth: 136, min: 80, max: 280 },
  time: { defaultWidth: 104, min: 72, max: 200 },
  id: { defaultWidth: 78, min: 64, max: 140 },
  changes: { defaultWidth: 108, min: 76, max: 168 },
}

export const SPLIT_BOUNDS = {
  historyLeft: { defaultSize: 180, min: 140, max: 320 },
  historyRight: { defaultSize: 320, min: 240, max: 560 },
  historyBottom: { defaultSize: 260, min: 160, max: 480 },
  changesLeft: { defaultSize: 252, min: 180, max: 440 },
  prLeft: { defaultSize: 340, min: 240, max: 520 },
} as const

export type SplitKey = keyof typeof SPLIT_BOUNDS

export interface MaximizedGitPrefs {
  splits: Record<SplitKey, number>
  showGraph: boolean
  visibleColumns: readonly HistoryTableColumnId[]
  columnOrder: readonly HistoryTableColumnId[]
  columnWidths: Record<HistoryResizableColumnId, number>
}

const STORAGE_KEY = 'git:maximized-layout:v1'

export const DEFAULT_HISTORY_TABLE_PREFS: Pick<
  MaximizedGitPrefs,
  'showGraph' | 'visibleColumns' | 'columnOrder' | 'columnWidths'
> = {
  showGraph: true,
  visibleColumns: ['subject', 'author', 'time'],
  columnOrder: ['subject', 'author', 'time', 'id', 'changes'],
  columnWidths: {
    author: HISTORY_COLUMN_BOUNDS.author.defaultWidth,
    time: HISTORY_COLUMN_BOUNDS.time.defaultWidth,
    id: HISTORY_COLUMN_BOUNDS.id.defaultWidth,
    changes: HISTORY_COLUMN_BOUNDS.changes.defaultWidth,
  },
}

export const DEFAULT_MAXIMIZED_PREFS: MaximizedGitPrefs = {
  splits: {
    historyLeft: SPLIT_BOUNDS.historyLeft.defaultSize,
    historyRight: SPLIT_BOUNDS.historyRight.defaultSize,
    historyBottom: SPLIT_BOUNDS.historyBottom.defaultSize,
    changesLeft: SPLIT_BOUNDS.changesLeft.defaultSize,
    prLeft: SPLIT_BOUNDS.prLeft.defaultSize,
  },
  ...DEFAULT_HISTORY_TABLE_PREFS,
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

function isColumnId(value: unknown): value is HistoryTableColumnId {
  return (
    value === 'subject' ||
    value === 'author' ||
    value === 'time' ||
    value === 'id' ||
    value === 'changes'
  )
}

function sanitizeColumnOrder(raw: unknown): HistoryTableColumnId[] {
  const seen = new Set<HistoryTableColumnId>()
  const order: HistoryTableColumnId[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isColumnId(item) && !seen.has(item)) {
        seen.add(item)
        order.push(item)
      }
    }
  }
  for (const col of ALL_HISTORY_COLUMNS) {
    if (!seen.has(col)) order.push(col)
  }
  return order
}

function sanitizeVisibleColumns(raw: unknown): HistoryTableColumnId[] {
  if (!Array.isArray(raw)) return [...DEFAULT_HISTORY_TABLE_PREFS.visibleColumns]
  const seen = new Set<HistoryTableColumnId>(['subject'])
  for (const item of raw) {
    if (isColumnId(item)) seen.add(item)
  }
  return [...seen]
}

function loadPrefs(): MaximizedGitPrefs {
  const raw = readJson<Partial<MaximizedGitPrefs> | null>(STORAGE_KEY, null)
  if (!raw || typeof raw !== 'object') return DEFAULT_MAXIMIZED_PREFS
  const rawSplits =
    raw.splits && typeof raw.splits === 'object'
      ? (raw.splits as Partial<Record<SplitKey, unknown>>)
      : {}
  const rawWidths =
    raw.columnWidths && typeof raw.columnWidths === 'object'
      ? (raw.columnWidths as Partial<Record<HistoryResizableColumnId, unknown>>)
      : {}
  return {
    splits: {
      historyLeft: clamp(
        rawSplits.historyLeft,
        SPLIT_BOUNDS.historyLeft.defaultSize,
        SPLIT_BOUNDS.historyLeft.min,
        SPLIT_BOUNDS.historyLeft.max,
      ),
      historyRight: clamp(
        rawSplits.historyRight,
        SPLIT_BOUNDS.historyRight.defaultSize,
        SPLIT_BOUNDS.historyRight.min,
        SPLIT_BOUNDS.historyRight.max,
      ),
      historyBottom: clamp(
        rawSplits.historyBottom,
        SPLIT_BOUNDS.historyBottom.defaultSize,
        SPLIT_BOUNDS.historyBottom.min,
        SPLIT_BOUNDS.historyBottom.max,
      ),
      changesLeft: clamp(
        rawSplits.changesLeft,
        SPLIT_BOUNDS.changesLeft.defaultSize,
        SPLIT_BOUNDS.changesLeft.min,
        SPLIT_BOUNDS.changesLeft.max,
      ),
      prLeft: clamp(
        rawSplits.prLeft,
        SPLIT_BOUNDS.prLeft.defaultSize,
        SPLIT_BOUNDS.prLeft.min,
        SPLIT_BOUNDS.prLeft.max,
      ),
    },
    showGraph: typeof raw.showGraph === 'boolean' ? raw.showGraph : true,
    visibleColumns: sanitizeVisibleColumns(raw.visibleColumns),
    columnOrder: sanitizeColumnOrder(raw.columnOrder),
    columnWidths: {
      author: clamp(
        rawWidths.author,
        HISTORY_COLUMN_BOUNDS.author.defaultWidth,
        HISTORY_COLUMN_BOUNDS.author.min,
        HISTORY_COLUMN_BOUNDS.author.max,
      ),
      time: clamp(
        rawWidths.time,
        HISTORY_COLUMN_BOUNDS.time.defaultWidth,
        HISTORY_COLUMN_BOUNDS.time.min,
        HISTORY_COLUMN_BOUNDS.time.max,
      ),
      id: clamp(
        rawWidths.id,
        HISTORY_COLUMN_BOUNDS.id.defaultWidth,
        HISTORY_COLUMN_BOUNDS.id.min,
        HISTORY_COLUMN_BOUNDS.id.max,
      ),
      changes: clamp(
        rawWidths.changes,
        HISTORY_COLUMN_BOUNDS.changes.defaultWidth,
        HISTORY_COLUMN_BOUNDS.changes.min,
        HISTORY_COLUMN_BOUNDS.changes.max,
      ),
    },
  }
}

let current: MaximizedGitPrefs | null = null
const listeners = new Set<() => void>()

function getSnapshot(): MaximizedGitPrefs {
  current ??= loadPrefs()
  return current
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function update(next: MaximizedGitPrefs): void {
  current = next
  writeJson(STORAGE_KEY, next)
  for (const listener of listeners) listener()
}

export function setMaximizedSplit(key: SplitKey, size: number): void {
  const prev = getSnapshot()
  const bounds = SPLIT_BOUNDS[key]
  const clamped = clamp(size, bounds.defaultSize, bounds.min, bounds.max)
  if (prev.splits[key] === clamped) return
  update({ ...prev, splits: { ...prev.splits, [key]: clamped } })
}

export function setHistoryShowGraph(showGraph: boolean): void {
  const prev = getSnapshot()
  if (prev.showGraph === showGraph) return
  update({ ...prev, showGraph })
}

export function toggleHistoryColumn(col: HistoryResizableColumnId, visible: boolean): void {
  const prev = getSnapshot()
  const set = new Set<HistoryTableColumnId>(prev.visibleColumns)
  if (visible) set.add(col)
  else set.delete(col)
  set.add('subject')
  const next = [...set]
  if (
    next.length === prev.visibleColumns.length &&
    next.every((c, i) => prev.visibleColumns[i] === c)
  ) {
    return
  }
  update({ ...prev, visibleColumns: next })
}

export function setHistoryColumnWidth(col: HistoryResizableColumnId, width: number): void {
  const prev = getSnapshot()
  const bounds = HISTORY_COLUMN_BOUNDS[col]
  const clamped = clamp(width, bounds.defaultWidth, bounds.min, bounds.max)
  if (prev.columnWidths[col] === clamped) return
  update({ ...prev, columnWidths: { ...prev.columnWidths, [col]: clamped } })
}

export function moveHistoryColumn(
  from: HistoryTableColumnId,
  to: HistoryTableColumnId,
  position: 'before' | 'after',
): void {
  if (from === to) return
  const prev = getSnapshot()
  const without = prev.columnOrder.filter((col) => col !== from)
  const targetIndex = without.indexOf(to)
  if (targetIndex < 0) return
  const insertAt = position === 'after' ? targetIndex + 1 : targetIndex
  without.splice(insertAt, 0, from)
  if (without.every((col, idx) => prev.columnOrder[idx] === col)) return
  update({ ...prev, columnOrder: without })
}

export function restoreHistoryTableDefaults(): void {
  const prev = getSnapshot()
  update({
    ...prev,
    showGraph: DEFAULT_HISTORY_TABLE_PREFS.showGraph,
    visibleColumns: [...DEFAULT_HISTORY_TABLE_PREFS.visibleColumns],
    columnOrder: [...DEFAULT_HISTORY_TABLE_PREFS.columnOrder],
    columnWidths: { ...DEFAULT_HISTORY_TABLE_PREFS.columnWidths },
  })
}

export function useMaximizedGitPrefs(): MaximizedGitPrefs {
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_MAXIMIZED_PREFS)
}
