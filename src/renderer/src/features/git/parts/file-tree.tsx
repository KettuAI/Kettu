import {
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type UIEvent,
} from 'react'
import { ArrowDown01Icon, ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { changeEntryKey, type ChangedFile } from '@shared/git'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { DropdownMenu, DropdownMenuContent } from '@renderer/components/ui/dropdown-menu'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { foldersAbove } from '@renderer/features/files/paths'
import { VirtualRows } from '@renderer/features/files/virtual-rows'
import { Glyph } from '@renderer/features/shell/glyph'
import { isMod } from '@renderer/lib/platform'
import { useUiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import { GitSection } from './bar'
import { focusListRowIfFree } from './context-menu-anchor'
import { GIT_MENU_CLASS } from './menu'
import { LineCounts } from './counts'
import {
  buildVisibleRows,
  defaultCanTick,
  folderCheckState,
  folderKey,
  type CheckState,
  type GitFileTreeSection,
  type GitVisibleRow,
} from './file-tree-model'
import { GitFileLabel, GitRowEnd, GitRowMain } from './list'
import { GIT_ROW_HEIGHT, gitRowsGlide, gitVirtualRowsGlide } from './list-rows'
import {
  EMPTY_LIST_SELECTION,
  extendListSelection,
  pruneListSelection,
  selectForContextMenu,
  singleListSelection,
  toggleListSelection,
  type ListSelectionState,
} from './list-selection'

export type { CheckState, GitFileTreeSection } from './file-tree-model'

/** External selection state for checkboxes; omit when a view renders files without ticks (e.g. PR). */
export interface GitFileTreeSelection {
  /** Tri-state check status of one file (`'mixed'` supports partial-file selection). */
  stateOf: (file: ChangedFile) => CheckState
  /** Called when one file's checkbox is toggled. */
  onToggleFile: (file: ChangedFile, checked: boolean) => void
  /** Called when a folder's checkbox is toggled with all of its tickable descendant files. */
  onToggleFolder: (files: readonly ChangedFile[], checked: boolean) => void
  /** Whether a file can be ticked; defaults to every file except conflicted ones. */
  canTick?: (file: ChangedFile) => boolean
}

const VIRTUALIZE_THRESHOLD = 40
const EMPTY_OVERRIDES: ReadonlyMap<string, boolean> = new Map()

type VirtualAnchor = { getBoundingClientRect: () => DOMRect }

function pointAnchor(x: number, y: number): VirtualAnchor {
  return {
    getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }),
  }
}

function isFocusableRow(row: GitVisibleRow | undefined): boolean {
  return row !== undefined && row.kind !== 'section'
}

function findNextFocusable(
  rows: readonly GitVisibleRow[],
  start: number,
  step: 1 | -1,
): number | null {
  for (let i = start; i >= 0 && i < rows.length; i += step) {
    if (isFocusableRow(rows[i])) return i
  }
  return null
}

function resolveSelectedFiles(
  rows: readonly GitVisibleRow[],
  selectedKeys: ReadonlySet<string>,
): ChangedFile[] {
  if (selectedKeys.size === 0) return []
  const out: ChangedFile[] = []
  const seen = new Set<string>()
  const push = (file: ChangedFile): void => {
    const key = changeEntryKey(file)
    if (seen.has(key)) return
    seen.add(key)
    out.push(file)
  }
  for (const row of rows) {
    if (row.kind === 'section' || !selectedKeys.has(row.key)) continue
    if (row.kind === 'file') {
      push(row.file)
    } else {
      for (const file of row.files) push(file)
    }
  }
  return out
}

/** Read the live viewport only when switching into a virtual list, never on each render. */
function VirtualTreeRows({
  getInitialScroll,
  ...props
}: Omit<ComponentProps<typeof VirtualRows>, 'initialScroll'> & { getInitialScroll: () => number }) {
  const [initialScroll] = useState(getInitialScroll)
  return <VirtualRows {...props} initialScroll={initialScroll} />
}

/**
 * Reusable Git file tree / flat list shared across the Changes page, PR changed files, and
 * maximized views. Checkboxes are optional and always controlled externally via `selection`.
 * Virtualizes automatically once visible rows grow large and no inline diff is expanded.
 */
export function GitFileTree({
  files,
  sections: sectionsProp,
  mode = 'tree',
  selection,
  multiSelect = false,
  selectionState,
  onSelectionStateChange,
  selectedKey = null,
  selectedFilePath = null,
  revealFile,
  onSelectKey,
  onOpenFile,
  onToggleInline,
  expandedInlineKeys,
  renderInlineDiff,
  renderFileActions,
  fileActionSlots = 0,
  renderFileContextMenu,
  renderMultiContextMenu,
  showLineCounts = true,
  resetKey = '',
  className,
  'aria-label': ariaLabel,
}: {
  /** Simple single-list input (used by PR files and maximized views). Ignored if `sections` is set. */
  files?: readonly ChangedFile[]
  /** Multi-section input (used by Changes for conflicts or session groups). */
  sections?: readonly GitFileTreeSection[]
  /** Display mode for single-list `files`. Defaults to `'tree'`. */
  mode?: 'tree' | 'flat'
  /** Optional external checkbox controller; omit to render the tree without checkboxes. */
  selection?: GitFileTreeSelection
  /** Enables Shift range, Cmd/Ctrl toggle, and Shift+Arrow multi-row selection. */
  multiSelect?: boolean
  /** Controlled multi-selection state when `multiSelect` is true. */
  selectionState?: ListSelectionState
  /** Called when multi-selection changes, along with the newly focused file (if any). */
  onSelectionStateChange?: (next: ListSelectionState, activeFile: ChangedFile | null) => void
  /** Explicit row key (`folder:...` or `file:...` / entry key) currently selected. */
  selectedKey?: string | null
  /** Fallback file path highlighted when `selectedKey` is null (e.g. active diff tab). */
  selectedFilePath?: string | null
  /** Changes restores the explicit file, not the old viewport coordinates. */
  revealFile?: ChangedFile | null
  onSelectKey?: (key: string, file: ChangedFile | null) => void
  onOpenFile?: (file: ChangedFile, options: { preview: boolean }) => void
  /** Optional inline-diff toggle (e.g. Alt+click on a file row). */
  onToggleInline?: (file: ChangedFile) => void
  expandedInlineKeys?: ReadonlySet<string>
  renderInlineDiff?: (file: ChangedFile, panelId: string) => ReactNode
  renderFileActions?: (file: ChangedFile) => ReactNode
  fileActionSlots?: 0 | 1 | 2 | 3
  renderFileContextMenu?: (file: ChangedFile, close: () => void) => ReactNode
  /** Context menu rendered when right-clicking a multi-file selection (or multi-file folder). */
  renderMultiContextMenu?: (files: readonly ChangedFile[], close: () => void) => ReactNode
  showLineCounts?: boolean
  /** Resets folder collapse overrides and scroll position when the underlying repo/list changes. */
  resetKey?: string
  className?: string
  'aria-label'?: string
}) {
  const sections = useMemo<readonly GitFileTreeSection[]>(() => {
    if (sectionsProp) return sectionsProp
    return [{ id: '', files: files ?? [], mode, selectable: true, showCounts: showLineCounts }]
  }, [sectionsProp, files, mode, showLineCounts])

  const [overrideState, setOverrideState] = useState<{
    resetKey: string
    map: ReadonlyMap<string, boolean>
  }>(() => {
    // Seed only the owning section. Later folder toggles remain entirely user-controlled.
    const section = revealFile && sections.find((item) => item.files.includes(revealFile))
    if (!section || !revealFile) return { resetKey, map: EMPTY_OVERRIDES }
    const map = new Map(
      foldersAbove(revealFile.path).map((path) => [folderKey(section.id, path), false]),
    )
    return { resetKey, map }
  })
  const collapsedOverrides =
    overrideState.resetKey === resetKey ? overrideState.map : EMPTY_OVERRIDES

  const { rows, keyToIndex } = useMemo(
    () => buildVisibleRows(sections, collapsedOverrides, showLineCounts),
    [sections, collapsedOverrides, showLineCounts],
  )

  const selectableRowKeys = useMemo(
    () => rows.filter((row) => row.kind !== 'section').map((row) => row.key),
    [rows],
  )
  const validRowKeys = useMemo<ReadonlySet<string>>(
    () => new Set(selectableRowKeys),
    [selectableRowKeys],
  )
  const prunedSelection = useMemo(
    () =>
      multiSelect && selectionState
        ? pruneListSelection(selectionState, validRowKeys)
        : EMPTY_LIST_SELECTION,
    [multiSelect, selectionState, validRowKeys],
  )
  const fallbackAnchorKey = useMemo<string | null>(() => {
    if (!multiSelect || selectedFilePath === null) return null
    const match = rows.find(
      (row) =>
        row.kind === 'file' &&
        (revealFile ? row.file === revealFile : row.file.path === selectedFilePath),
    )
    return match?.key ?? null
  }, [multiSelect, rows, selectedFilePath, revealFile])

  const [menuState, setMenuState] = useState<{
    rowKey: string
    anchor: VirtualAnchor
    file: ChangedFile | null
    multiFiles: readonly ChangedFile[] | null
  } | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)

  const hasExpandedInline = useMemo(() => {
    if (!expandedInlineKeys || expandedInlineKeys.size === 0 || !renderInlineDiff) return false
    return rows.some((row) => row.kind === 'file' && expandedInlineKeys.has(row.entryKey))
  }, [expandedInlineKeys, renderInlineDiff, rows])

  const useVirtual = !hasExpandedInline && rows.length >= VIRTUALIZE_THRESHOLD

  const rootRef = useRef<HTMLDivElement>(null)
  const plainListRef = useRef<HTMLDivElement>(null)
  const revealSeqRef = useRef(0)
  const [reveal, setReveal] = useState<{ index: number; seq: number } | null>(null)
  const pendingFocusIndexRef = useRef<number | null>(null)
  const rowHeight = GIT_ROW_HEIGHT * useUiScale()
  // Only a picked file present at mount can request restoration. The default preview never does.
  const initialKey = revealFile && !prunedSelection.focus ? fallbackAnchorKey : null
  const pendingRestore = useRef(initialKey)
  const scroll = useRef({
    resetKey,
    top: useVirtual && initialKey ? (keyToIndex.get(initialKey) ?? 0) * rowHeight : 0,
  })
  const getScroll = useCallback(
    () => (scroll.current.resetKey === resetKey ? scroll.current.top : 0),
    [resetKey],
  )
  const saveScroll = useCallback(
    (top: number) => {
      scroll.current = { resetKey, top }
    },
    [resetKey],
  )
  // Keyboard requests belong to the current virtual list, not a later remount.
  if (!useVirtual && reveal) setReveal(null)

  useLayoutEffect(() => {
    if (scroll.current.resetKey !== resetKey) scroll.current = { resetKey, top: 0 }
    const list = plainListRef.current
    if (list) list.scrollTop = getScroll()
  }, [getScroll, resetKey, useVirtual])

  useLayoutEffect(() => {
    const key = pendingRestore.current
    if (!key) return
    const list = rootRef.current?.firstElementChild
    const index = keyToIndex.get(key)
    if (!list || index === undefined || key !== initialKey) {
      pendingRestore.current = null
      return
    }
    const show = (): void => {
      pendingRestore.current = null
      if (useVirtual) list.scrollTo?.({ top: index * rowHeight })
      else list.querySelector(`[data-tree-index="${index}"]`)?.scrollIntoView({ block: 'nearest' })
      saveScroll(list.scrollTop)
    }
    if (list.clientHeight) return show()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (!list.clientHeight) return
      observer.disconnect()
      show()
    })
    observer.observe(list)
    return () => observer.disconnect()
  }, [initialKey, keyToIndex, rowHeight, saveScroll, useVirtual])

  const hadPick = useRef(false)
  useLayoutEffect(() => {
    // A removed pick falls back once, independently of mount restoration and keyboard navigation.
    const lostPick = hadPick.current && revealFile === null
    hadPick.current = !!revealFile
    if (lostPick && fallbackAnchorKey && !prunedSelection.focus) {
      saveScroll(0)
      rootRef.current?.firstElementChild?.scrollTo?.({ top: 0 })
    }
  }, [revealFile, fallbackAnchorKey, prunedSelection.focus, saveScroll])

  const focusRowByIndex = useCallback(
    (index: number): boolean => {
      const container = rootRef.current
      if (!container) return false
      const row = container.querySelector<HTMLElement>(`[data-tree-index="${index}"]`)
      const main = row?.querySelector<HTMLElement>('.kg-row__main')
      if (!main) return false
      main.focus({ preventScroll: true })
      if (!useVirtual) row?.scrollIntoView({ block: 'nearest' })
      return true
    },
    [useVirtual],
  )

  useLayoutEffect(() => {
    const pending = pendingFocusIndexRef.current
    if (pending === null) return
    if (focusRowByIndex(pending)) pendingFocusIndexRef.current = null
  })

  const setPlainList = useCallback((el: HTMLDivElement | null) => {
    plainListRef.current = el
    const detach = gitRowsGlide(el)
    return () => {
      plainListRef.current = null
      detach?.()
    }
  }, [])

  const handlePlainScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      saveScroll(event.currentTarget.scrollTop)
    },
    [saveScroll],
  )

  const toggleFolder = useCallback(
    (key: string, nextCollapsed: boolean) => {
      setOverrideState((prev) => {
        const base = prev.resetKey === resetKey ? prev.map : EMPTY_OVERRIDES
        const next = new Map(base)
        next.set(key, nextCollapsed)
        return { resetKey, map: next }
      })
    },
    [resetKey],
  )

  const canTick = selection?.canTick ?? defaultCanTick

  const toggleFolderTick = useCallback(
    (folderFiles: readonly ChangedFile[]) => {
      if (!selection) return
      const tickable = folderFiles.filter((file) => canTick(file))
      if (tickable.length === 0) return
      const current = folderCheckState(tickable, selection.stateOf, canTick)
      selection.onToggleFolder(tickable, current !== 'on')
    },
    [selection, canTick],
  )

  const latestRef = useRef({
    rows,
    selectableRowKeys,
    prunedSelection,
    fallbackAnchorKey,
    multiSelect,
    selection,
    canTick,
    onSelectionStateChange,
    onSelectKey,
    onOpenFile,
    onToggleInline,
    renderFileContextMenu,
    renderMultiContextMenu,
  })
  useLayoutEffect(() => {
    latestRef.current = {
      rows,
      selectableRowKeys,
      prunedSelection,
      fallbackAnchorKey,
      multiSelect,
      selection,
      canTick,
      onSelectionStateChange,
      onSelectKey,
      onOpenFile,
      onToggleInline,
      renderFileContextMenu,
      renderMultiContextMenu,
    }
  }, [
    rows,
    selectableRowKeys,
    prunedSelection,
    fallbackAnchorKey,
    multiSelect,
    selection,
    canTick,
    onSelectionStateChange,
    onSelectKey,
    onOpenFile,
    onToggleInline,
    renderFileContextMenu,
    renderMultiContextMenu,
  ])

  const moveFocusToIndex = useCallback(
    (index: number, options?: { extend?: boolean }) => {
      const cur = latestRef.current
      const target = cur.rows[index]
      if (!target || target.kind === 'section') return
      const targetFile = target.kind === 'file' ? target.file : null
      if (cur.multiSelect && cur.onSelectionStateChange) {
        const next = options?.extend
          ? extendListSelection(cur.prunedSelection, cur.selectableRowKeys, target.key, {
              fallbackAnchor: cur.fallbackAnchorKey,
            })
          : singleListSelection(target.key)
        cur.onSelectionStateChange(next, targetFile)
      } else {
        cur.onSelectKey?.(target.key, targetFile)
      }
      if (useVirtual) {
        revealSeqRef.current += 1
        setReveal({ index, seq: revealSeqRef.current })
        if (!focusRowByIndex(index)) {
          pendingFocusIndexRef.current = index
        }
      } else if (!focusRowByIndex(index)) {
        pendingFocusIndexRef.current = index
      }
    },
    [useVirtual, focusRowByIndex],
  )

  const handleFolderClick = useCallback(
    (
      event: MouseEvent<HTMLDivElement>,
      row: Extract<GitVisibleRow, { kind: 'folder' }>,
      rowIndex: number,
    ) => {
      if (event.target instanceof Element && event.target.closest('[data-slot="checkbox"]')) {
        return
      }
      const cur = latestRef.current
      if (cur.multiSelect && cur.onSelectionStateChange) {
        if (event.shiftKey) {
          const next = extendListSelection(cur.prunedSelection, cur.selectableRowKeys, row.key, {
            additive: isMod(event),
            fallbackAnchor: cur.fallbackAnchorKey,
          })
          cur.onSelectionStateChange(next, null)
          focusRowByIndex(rowIndex)
          return
        }
        if (isMod(event)) {
          const next = toggleListSelection(cur.prunedSelection, row.key)
          cur.onSelectionStateChange(next, null)
          focusRowByIndex(rowIndex)
          return
        }
        cur.onSelectionStateChange(singleListSelection(row.key), null)
      } else {
        cur.onSelectKey?.(row.key, null)
      }
      toggleFolder(row.key, !row.collapsed)
    },
    [focusRowByIndex, toggleFolder],
  )

  const handleFileClick = useCallback(
    (
      event: MouseEvent<HTMLButtonElement>,
      row: Extract<GitVisibleRow, { kind: 'file' }>,
      rowIndex: number,
    ) => {
      const cur = latestRef.current
      if (cur.multiSelect && cur.onSelectionStateChange) {
        if (event.shiftKey) {
          const next = extendListSelection(cur.prunedSelection, cur.selectableRowKeys, row.key, {
            additive: isMod(event),
            fallbackAnchor: cur.fallbackAnchorKey,
          })
          cur.onSelectionStateChange(next, row.file)
          focusRowByIndex(rowIndex)
          return
        }
        if (isMod(event)) {
          const next = toggleListSelection(cur.prunedSelection, row.key)
          cur.onSelectionStateChange(next, next.selected.has(row.key) ? row.file : null)
          focusRowByIndex(rowIndex)
          return
        }
        cur.onSelectionStateChange(singleListSelection(row.key), row.file)
      } else {
        cur.onSelectKey?.(row.key, row.file)
      }
      if (event.altKey && cur.onToggleInline) {
        cur.onToggleInline(row.file)
        return
      }
      cur.onOpenFile?.(row.file, { preview: true })
    },
    [focusRowByIndex],
  )

  const handleFileDoubleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>, row: Extract<GitVisibleRow, { kind: 'file' }>) => {
      const cur = latestRef.current
      if (cur.multiSelect && (event.shiftKey || isMod(event))) return
      if (cur.multiSelect && cur.onSelectionStateChange) {
        cur.onSelectionStateChange(singleListSelection(row.key), row.file)
      } else {
        cur.onSelectKey?.(row.key, row.file)
      }
      cur.onOpenFile?.(row.file, { preview: false })
    },
    [],
  )

  const handleToggleFileTick = useCallback(
    (row: Extract<GitVisibleRow, { kind: 'file' }>, checked: boolean) => {
      const cur = latestRef.current
      if (!cur.selection) return
      if (cur.multiSelect && cur.prunedSelection.selected.has(row.key)) {
        const selectedTickable = resolveSelectedFiles(
          cur.rows,
          cur.prunedSelection.selected,
        ).filter((file) => cur.canTick(file))
        if (selectedTickable.length > 1) {
          cur.selection.onToggleFolder(selectedTickable, checked)
          return
        }
      }
      cur.selection.onToggleFile(row.file, checked)
    },
    [],
  )

  const handleToggleFolderRowTick = useCallback(
    (row: Extract<GitVisibleRow, { kind: 'folder' }>, checked: boolean) => {
      const cur = latestRef.current
      if (!cur.selection) return
      if (cur.multiSelect && cur.prunedSelection.selected.has(row.key)) {
        const selectedTickable = resolveSelectedFiles(
          cur.rows,
          cur.prunedSelection.selected,
        ).filter((file) => cur.canTick(file))
        if (selectedTickable.length > 1) {
          cur.selection.onToggleFolder(selectedTickable, checked)
          return
        }
      }
      toggleFolderTick(row.files)
    },
    [toggleFolderTick],
  )

  const handleRowContextMenu = useCallback(
    (event: MouseEvent<HTMLDivElement>, row: Exclude<GitVisibleRow, { kind: 'section' }>) => {
      const cur = latestRef.current
      if (!cur.renderFileContextMenu && !cur.renderMultiContextMenu) return
      if (!cur.multiSelect && row.kind !== 'file') return
      event.preventDefault()
      event.stopPropagation()
      const anchor = pointAnchor(event.clientX, event.clientY)
      if (cur.multiSelect && cur.onSelectionStateChange) {
        const nextSel = selectForContextMenu(cur.prunedSelection, row.key)
        if (nextSel !== cur.prunedSelection) {
          cur.onSelectionStateChange(nextSel, row.kind === 'file' ? row.file : null)
        }
        const selectedFiles = resolveSelectedFiles(cur.rows, nextSel.selected)
        if (selectedFiles.length > 1 && cur.renderMultiContextMenu) {
          setMenuState({ rowKey: row.key, anchor, file: null, multiFiles: selectedFiles })
          setMenuOpen(true)
          return
        }
        const singleFile = row.kind === 'file' ? row.file : (selectedFiles[0] ?? null)
        if (singleFile && cur.renderFileContextMenu) {
          setMenuState({ rowKey: row.key, anchor, file: singleFile, multiFiles: null })
          setMenuOpen(true)
        }
        return
      }
      if (row.kind === 'file' && cur.renderFileContextMenu) {
        cur.onSelectKey?.(row.key, row.file)
        setMenuState({ rowKey: row.key, anchor, file: row.file, multiFiles: null })
        setMenuOpen(true)
      }
    },
    [],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return
      if (event.altKey || event.metaKey || event.ctrlKey) return
      const target = event.target instanceof Element ? event.target : null
      if (!target) return
      // Let checkboxes handle their own Space/Enter natively.
      if (target.closest('[data-slot="checkbox"]')) return
      const rowEl = target.closest<HTMLElement>('[data-tree-index]')
      const rawIndex = rowEl?.dataset.treeIndex
      if (rawIndex === undefined) return
      const index = Number(rawIndex)
      if (!Number.isInteger(index)) return
      const row = rows[index]
      if (!row || row.kind === 'section') return

      const extend = multiSelect && event.shiftKey
      if (event.shiftKey && !multiSelect) return

      if (event.key === 'ArrowDown') {
        const next = findNextFocusable(rows, index + 1, 1)
        event.preventDefault()
        if (next !== null) moveFocusToIndex(next, { extend })
        return
      }
      if (event.key === 'ArrowUp') {
        const prev = findNextFocusable(rows, index - 1, -1)
        event.preventDefault()
        if (prev !== null) moveFocusToIndex(prev, { extend })
        return
      }
      if (event.key === 'Home') {
        const first = findNextFocusable(rows, 0, 1)
        event.preventDefault()
        if (first !== null) moveFocusToIndex(first, { extend })
        return
      }
      if (event.key === 'End') {
        const last = findNextFocusable(rows, rows.length - 1, -1)
        event.preventDefault()
        if (last !== null) moveFocusToIndex(last, { extend })
        return
      }
      if (event.key === 'PageDown' || event.key === 'PageUp') {
        const viewportHeight = rootRef.current?.clientHeight || 260
        const page = Math.max(1, Math.floor(viewportHeight / GIT_ROW_HEIGHT) - 1)
        const dir = event.key === 'PageDown' ? 1 : -1
        const approx = Math.max(0, Math.min(rows.length - 1, index + dir * page))
        const landed =
          findNextFocusable(rows, approx, dir) ??
          findNextFocusable(rows, approx, (dir * -1) as 1 | -1)
        event.preventDefault()
        if (landed !== null) moveFocusToIndex(landed, { extend })
        return
      }
      if (event.shiftKey) return
      if (event.key === 'Escape' && multiSelect && prunedSelection.selected.size > 1) {
        event.preventDefault()
        onSelectionStateChange?.(
          singleListSelection(row.key),
          row.kind === 'file' ? row.file : null,
        )
        return
      }
      if (event.key === 'ArrowRight') {
        if (row.kind === 'folder') {
          event.preventDefault()
          if (row.collapsed) {
            toggleFolder(row.key, false)
          } else {
            const next = findNextFocusable(rows, index + 1, 1)
            if (next !== null) moveFocusToIndex(next)
          }
        }
        return
      }
      if (event.key === 'ArrowLeft') {
        if (row.kind === 'folder') {
          event.preventDefault()
          if (!row.collapsed) {
            toggleFolder(row.key, true)
          } else if (row.parentKey !== null) {
            const parentIndex = keyToIndex.get(row.parentKey)
            if (parentIndex !== undefined) moveFocusToIndex(parentIndex)
          }
        } else if (row.kind === 'file') {
          if (expandedInlineKeys?.has(row.entryKey) && onToggleInline) {
            event.preventDefault()
            onToggleInline(row.file)
          } else if (row.parentKey !== null) {
            const parentIndex = keyToIndex.get(row.parentKey)
            if (parentIndex !== undefined) {
              event.preventDefault()
              moveFocusToIndex(parentIndex)
            }
          }
        }
        return
      }
      if (event.key === ' ' || event.key === 'Spacebar') {
        if (!target.closest('.kg-row__main')) return
        event.preventDefault()
        if (multiSelect && selection && prunedSelection.selected.has(row.key)) {
          const selectedTickable = resolveSelectedFiles(rows, prunedSelection.selected).filter(
            (file) => canTick(file),
          )
          if (selectedTickable.length > 1) {
            toggleFolderTick(selectedTickable)
            return
          }
        }
        if (row.kind === 'folder') {
          if (selection && row.selectable) {
            toggleFolderTick(row.files)
          } else {
            toggleFolder(row.key, !row.collapsed)
          }
        } else if (selection && row.selectable && canTick(row.file)) {
          const state = selection.stateOf(row.file)
          selection.onToggleFile(row.file, state !== 'on')
        }
      }
    },
    [
      keyToIndex,
      rows,
      multiSelect,
      prunedSelection,
      onSelectionStateChange,
      moveFocusToIndex,
      toggleFolder,
      expandedInlineKeys,
      onToggleInline,
      selection,
      canTick,
      toggleFolderTick,
    ],
  )

  const isRowSelected = (row: GitVisibleRow | undefined): boolean => {
    if (!row || row.kind === 'section') return false
    if (multiSelect && selectionState) {
      if (prunedSelection.selected.size > 0) return prunedSelection.selected.has(row.key)
      return row.key === fallbackAnchorKey
    }
    if (selectedKey !== null) return selectedKey === row.key
    return row.kind === 'file' && selectedFilePath !== null && selectedFilePath === row.file.path
  }

  const isInlineExpanded = (row: GitVisibleRow | undefined): boolean =>
    !!row && row.kind === 'file' && !!expandedInlineKeys?.has(row.entryKey) && !!renderInlineDiff

  const hasContextMenu = !!renderFileContextMenu || (multiSelect && !!renderMultiContextMenu)

  const renderRow = (row: GitVisibleRow, rowIndex: number, virtualized: boolean): ReactNode => {
    if (row.kind === 'section') {
      return (
        <GitSection
          key={row.key}
          className={cn(virtualized ? 'h-(--git-row-height)' : row.spacerBefore && 'mt-1.5')}
        >
          <span>{row.title}</span>
          {row.count !== undefined && (
            <span className="font-medium text-tertiary tabular">{row.count}</span>
          )}
          <span className="flex-1" />
          {row.action}
        </GitSection>
      )
    }

    const selected = isRowSelected(row)
    const prevRow = rowIndex > 0 ? rows[rowIndex - 1] : undefined
    const nextRow = rowIndex + 1 < rows.length ? rows[rowIndex + 1] : undefined
    const expanded = isInlineExpanded(row)
    const selectedPrev = selected && isRowSelected(prevRow) && !isInlineExpanded(prevRow)
    const selectedNext = selected && !expanded && isRowSelected(nextRow)

    if (row.kind === 'folder') {
      const showCheckbox = !!selection && row.selectable
      const checkState = showCheckbox
        ? folderCheckState(row.files, selection.stateOf, canTick)
        : null
      return (
        <FolderRow
          key={row.key}
          row={row}
          rowIndex={rowIndex}
          selected={selected}
          selectedPrev={selectedPrev}
          selectedNext={selectedNext}
          multiSelect={multiSelect}
          menuOpen={menuOpen && menuState?.rowKey === row.key}
          checkState={checkState}
          onPick={multiSelect ? undefined : onSelectKey}
          onClickRow={handleFolderClick}
          onContextMenuRow={multiSelect && hasContextMenu ? handleRowContextMenu : undefined}
          onToggleTick={handleToggleFolderRowTick}
        />
      )
    }

    const showCheckbox = !!selection && row.selectable && canTick(row.file)
    const checkState = showCheckbox ? selection.stateOf(row.file) : null

    return (
      <FileRow
        key={row.key}
        row={row}
        rowIndex={rowIndex}
        selected={selected}
        selectedPrev={selectedPrev}
        selectedNext={selectedNext}
        multiSelect={multiSelect}
        menuOpen={menuOpen && menuState?.rowKey === row.key}
        checkState={checkState}
        expanded={expanded}
        onPick={multiSelect ? undefined : onSelectKey}
        onClickFile={handleFileClick}
        onDoubleClickFile={handleFileDoubleClick}
        onContextMenuRow={hasContextMenu ? handleRowContextMenu : undefined}
        onToggleTick={handleToggleFileTick}
        renderInlineDiff={renderInlineDiff}
        renderActions={renderFileActions}
        actionSlots={fileActionSlots}
        deferPaint={!virtualized}
      />
    )
  }

  return (
    <div
      ref={rootRef}
      role="tree"
      aria-label={ariaLabel}
      aria-multiselectable={multiSelect || undefined}
      data-menu-open={menuOpen ? '' : undefined}
      onKeyDown={handleKeyDown}
      className={cn('kg-list kg-tree flex min-h-0 flex-1 flex-col', className)}
    >
      {useVirtual ? (
        <VirtualTreeRows
          key={resetKey}
          count={rows.length}
          rowHeight={GIT_ROW_HEIGHT}
          scrollTo={reveal?.index ?? null}
          scrollKey={reveal?.seq ?? null}
          getInitialScroll={getScroll}
          onScrollTop={saveScroll}
          glide={gitVirtualRowsGlide}
          className="flex-1 px-1.5 py-1"
        >
          {(index) => renderRow(rows[index]!, index, true)}
        </VirtualTreeRows>
      ) : (
        <div
          ref={setPlainList}
          data-tree-scroll=""
          onScroll={handlePlainScroll}
          className="relative isolate flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain px-1.5 py-1"
        >
          {rows.map((row, index) => renderRow(row, index, false))}
        </div>
      )}
      {menuState && (
        <DropdownMenu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onOpenChangeComplete={(open) => {
            if (!open) setMenuState(null)
          }}
        >
          <DropdownMenuContent
            anchor={menuState.anchor}
            side="right"
            sideOffset={0}
            align="start"
            alignOffset={4}
            finalFocus={() =>
              focusListRowIfFree(
                () =>
                  rootRef.current?.querySelector<HTMLElement>(
                    `[data-tree-row-key="${CSS.escape(menuState.rowKey)}"] .kg-row__main`,
                  ) ??
                  rootRef.current?.querySelector<HTMLElement>(
                    '.kg-row[data-selected] .kg-row__main',
                  ),
              )
            }
            className={GIT_MENU_CLASS}
          >
            {menuState.multiFiles && renderMultiContextMenu
              ? renderMultiContextMenu(menuState.multiFiles, () => setMenuOpen(false))
              : menuState.file && renderFileContextMenu
                ? renderFileContextMenu(menuState.file, () => setMenuOpen(false))
                : null}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}

const FolderRow = memo(function FolderRow({
  row,
  rowIndex,
  selected,
  selectedPrev,
  selectedNext,
  multiSelect,
  menuOpen,
  checkState,
  onPick,
  onClickRow,
  onContextMenuRow,
  onToggleTick,
}: {
  row: Extract<GitVisibleRow, { kind: 'folder' }>
  rowIndex: number
  selected: boolean
  selectedPrev: boolean
  selectedNext: boolean
  multiSelect: boolean
  menuOpen: boolean
  checkState: CheckState | null
  onPick?: (key: string, file: ChangedFile | null) => void
  onClickRow: (
    event: MouseEvent<HTMLDivElement>,
    row: Extract<GitVisibleRow, { kind: 'folder' }>,
    rowIndex: number,
  ) => void
  onContextMenuRow?: (
    event: MouseEvent<HTMLDivElement>,
    row: Extract<GitVisibleRow, { kind: 'folder' }>,
  ) => void
  onToggleTick: (row: Extract<GitVisibleRow, { kind: 'folder' }>, checked: boolean) => void
}) {
  const { t } = useTranslation('git')
  const depthStyle = { '--kg-depth': row.depth } as CSSProperties

  return (
    <div
      data-tree-row-key={row.key}
      data-tree-index={rowIndex}
      data-folder-row={row.path}
      className="shrink-0"
    >
      <div
        role="treeitem"
        aria-expanded={!row.collapsed}
        aria-selected={selected}
        data-selected={selected || undefined}
        data-selected-prev={selectedPrev || undefined}
        data-selected-next={selectedNext || undefined}
        data-actions={menuOpen || undefined}
        style={depthStyle}
        onMouseDown={
          multiSelect
            ? (event) => {
                if (event.shiftKey) event.preventDefault()
              }
            : undefined
        }
        onClick={(event) => onClickRow(event, row, rowIndex)}
        onContextMenu={onContextMenuRow ? (event) => onContextMenuRow(event, row) : undefined}
        className="kg-row kg-tree__row kg-tree__folder"
      >
        <span className="kg-tree__car" aria-hidden>
          <Glyph icon={row.collapsed ? ArrowRight01Icon : ArrowDown01Icon} size={11} />
        </span>
        {checkState !== null && (
          <Checkbox
            checked={checkState === 'on'}
            indeterminate={checkState === 'mixed'}
            aria-label={t('pane.changes.tickFolder', { name: row.label })}
            onClick={(event) => event.stopPropagation()}
            onCheckedChange={(on) => onToggleTick(row, on)}
            className="kg-ck"
          />
        )}
        <GitRowMain title={row.path} onFocus={onPick ? () => onPick(row.key, null) : undefined}>
          <FileTypeIcon path={row.path} folder open={!row.collapsed} className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-ui text-secondary">{row.label}</span>
          {row.collapsed && (
            <span className="shrink-0 text-small text-placeholder tabular">{row.fileCount}</span>
          )}
        </GitRowMain>
      </div>
    </div>
  )
})

const FileRow = memo(function FileRow({
  row,
  rowIndex,
  selected,
  selectedPrev,
  selectedNext,
  multiSelect,
  menuOpen,
  checkState,
  expanded,
  onPick,
  onClickFile,
  onDoubleClickFile,
  onContextMenuRow,
  onToggleTick,
  renderInlineDiff,
  renderActions,
  actionSlots,
  deferPaint,
}: {
  row: Extract<GitVisibleRow, { kind: 'file' }>
  rowIndex: number
  selected: boolean
  selectedPrev: boolean
  selectedNext: boolean
  multiSelect: boolean
  menuOpen: boolean
  checkState: CheckState | null
  expanded: boolean
  onPick?: (key: string, file: ChangedFile | null) => void
  onClickFile: (
    event: MouseEvent<HTMLButtonElement>,
    row: Extract<GitVisibleRow, { kind: 'file' }>,
    rowIndex: number,
  ) => void
  onDoubleClickFile: (
    event: MouseEvent<HTMLButtonElement>,
    row: Extract<GitVisibleRow, { kind: 'file' }>,
  ) => void
  onContextMenuRow?: (
    event: MouseEvent<HTMLDivElement>,
    row: Extract<GitVisibleRow, { kind: 'file' }>,
  ) => void
  onToggleTick: (row: Extract<GitVisibleRow, { kind: 'file' }>, checked: boolean) => void
  renderInlineDiff?: (file: ChangedFile, panelId: string) => ReactNode
  renderActions?: (file: ChangedFile) => ReactNode
  actionSlots: 0 | 1 | 2 | 3
  deferPaint: boolean
}) {
  const { t } = useTranslation('git')
  const panelId = useId()
  const [actionsMounted, setActionsMounted] = useState(expanded)
  if (expanded && !actionsMounted) setActionsMounted(true)

  const { file } = row
  const name = file.path.slice(file.path.lastIndexOf('/') + 1)
  const armActions = (): void => {
    if (!actionsMounted) setActionsMounted(true)
  }
  const depthStyle = row.inTree ? ({ '--kg-depth': row.depth } as CSSProperties) : undefined

  return (
    <div
      data-kettu-slot="git-change-row"
      data-tree-row-key={row.key}
      data-tree-index={rowIndex}
      data-file-entry={file.path}
      data-expanded={expanded || undefined}
      className={cn(
        'shrink-0',
        deferPaint &&
          !expanded &&
          !menuOpen &&
          // As in the sidebar's rows, the pointer does not lift it, and a theme has the margin.
          '[contain-intrinsic-size:auto_var(--git-row-height)] [overflow-clip-margin:16px] [content-visibility:auto] focus-within:[content-visibility:visible]',
      )}
    >
      <div
        role="treeitem"
        aria-selected={selected}
        aria-current={selected || undefined}
        data-selected={selected || undefined}
        data-selected-prev={selectedPrev || undefined}
        data-selected-next={selectedNext || undefined}
        data-actions={menuOpen || undefined}
        style={depthStyle}
        onPointerEnter={armActions}
        onPointerDown={armActions}
        onMouseDown={
          multiSelect
            ? (event) => {
                if (event.shiftKey) event.preventDefault()
              }
            : undefined
        }
        onFocus={armActions}
        onContextMenu={onContextMenuRow ? (event) => onContextMenuRow(event, row) : undefined}
        className={cn('kg-row', row.inTree && 'kg-tree__row')}
      >
        {row.inTree && <span className="kg-tree__car" aria-hidden />}
        {checkState !== null && (
          <Checkbox
            checked={checkState === 'on'}
            indeterminate={checkState === 'mixed'}
            aria-label={t('pane.changes.tick', { name })}
            onClick={(event) => event.stopPropagation()}
            onCheckedChange={(on) => onToggleTick(row, on)}
            className="kg-ck"
          />
        )}
        <GitRowMain
          aria-expanded={renderInlineDiff ? expanded : undefined}
          aria-controls={expanded ? panelId : undefined}
          title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
          onFocus={onPick ? () => onPick(row.key, file) : undefined}
          onClick={(event) => onClickFile(event, row, rowIndex)}
          onDoubleClick={(event) => onDoubleClickFile(event, row)}
        >
          <GitFileLabel path={file.path} status={file.status} showFolder={row.showFolder} />
        </GitRowMain>
        {(row.showCounts || (actionSlots > 0 && renderActions)) && (
          <GitRowEnd
            slots={actionSlots}
            counts={
              row.showCounts && (
                <LineCounts insertions={file.insertions} deletions={file.deletions} columns />
              )
            }
            actions={actionsMounted && renderActions ? renderActions(file) : null}
          />
        )}
      </div>
      {expanded && renderInlineDiff && renderInlineDiff(file, panelId)}
    </div>
  )
})
