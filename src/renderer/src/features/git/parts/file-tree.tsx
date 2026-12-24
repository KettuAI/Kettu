import {
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type UIEvent,
} from 'react'
import { ArrowDown01Icon, ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ChangedFile } from '@shared/git'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { DropdownMenu, DropdownMenuContent } from '@renderer/components/ui/dropdown-menu'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { VirtualRows } from '@renderer/features/files/virtual-rows'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { GitSection } from './bar'
import { GIT_MENU_CLASS } from './menu'
import { LineCounts } from './counts'
import {
  buildVisibleRows,
  defaultCanTick,
  folderCheckState,
  type CheckState,
  type GitFileTreeSection,
  type GitVisibleRow,
} from './file-tree-model'
import { GitFileLabel, GitRowEnd, GitRowMain } from './list'
import { GIT_ROW_HEIGHT, gitRowsGlide, gitVirtualRowsGlide } from './list-rows'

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
  selectedKey = null,
  selectedFilePath = null,
  onSelectKey,
  onOpenFile,
  onToggleInline,
  expandedInlineKeys,
  renderInlineDiff,
  renderFileActions,
  fileActionSlots = 0,
  renderFileContextMenu,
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
  /** Explicit row key (`folder:...` or `file:...` / entry key) currently selected. */
  selectedKey?: string | null
  /** Fallback file path highlighted when `selectedKey` is null (e.g. active diff tab). */
  selectedFilePath?: string | null
  onSelectKey?: (key: string, file: ChangedFile | null) => void
  onOpenFile?: (file: ChangedFile, options: { preview: boolean }) => void
  /** Optional inline-diff toggle (e.g. Alt+click on a file row). */
  onToggleInline?: (file: ChangedFile) => void
  expandedInlineKeys?: ReadonlySet<string>
  renderInlineDiff?: (file: ChangedFile, panelId: string) => ReactNode
  renderFileActions?: (file: ChangedFile) => ReactNode
  fileActionSlots?: 0 | 1 | 2 | 3
  renderFileContextMenu?: (file: ChangedFile, close: () => void) => ReactNode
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
  }>(() => ({ resetKey, map: EMPTY_OVERRIDES }))
  const collapsedOverrides =
    overrideState.resetKey === resetKey ? overrideState.map : EMPTY_OVERRIDES

  const { rows, keyToIndex } = useMemo(
    () => buildVisibleRows(sections, collapsedOverrides, showLineCounts),
    [sections, collapsedOverrides, showLineCounts],
  )

  const hasExpandedInline = useMemo(() => {
    if (!expandedInlineKeys || expandedInlineKeys.size === 0 || !renderInlineDiff) return false
    return rows.some((row) => row.kind === 'file' && expandedInlineKeys.has(row.entryKey))
  }, [expandedInlineKeys, renderInlineDiff, rows])

  const useVirtual = !hasExpandedInline && rows.length >= VIRTUALIZE_THRESHOLD

  const rootRef = useRef<HTMLDivElement>(null)
  const plainListRef = useRef<HTMLDivElement>(null)
  const scrollTopRef = useRef(0)
  const [savedScrollState, setSavedScrollState] = useState<{ resetKey: string; top: number }>(
    () => ({ resetKey, top: 0 }),
  )
  const savedScroll = savedScrollState.resetKey === resetKey ? savedScrollState.top : 0
  const revealSeqRef = useRef(0)
  const [reveal, setReveal] = useState<{ index: number; seq: number } | null>(null)
  const pendingFocusIndexRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    scrollTopRef.current = 0
  }, [resetKey])

  useLayoutEffect(() => {
    if (!useVirtual && plainListRef.current && scrollTopRef.current > 0) {
      plainListRef.current.scrollTop = scrollTopRef.current
    }
  }, [useVirtual])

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

  const handleVirtualScroll = useCallback((top: number) => {
    scrollTopRef.current = top
  }, [])

  const handlePlainScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    scrollTopRef.current = event.currentTarget.scrollTop
  }, [])

  const toggleFolder = useCallback(
    (key: string, nextCollapsed: boolean) => {
      setSavedScrollState({ resetKey, top: scrollTopRef.current })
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

  const moveFocusToIndex = useCallback(
    (index: number) => {
      const target = rows[index]
      if (!target || target.kind === 'section') return
      onSelectKey?.(target.key, target.kind === 'file' ? target.file : null)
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
    [rows, onSelectKey, useVirtual, focusRowByIndex],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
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

      if (event.key === 'ArrowDown') {
        const next = findNextFocusable(rows, index + 1, 1)
        event.preventDefault()
        if (next !== null) moveFocusToIndex(next)
        return
      }
      if (event.key === 'ArrowUp') {
        const prev = findNextFocusable(rows, index - 1, -1)
        event.preventDefault()
        if (prev !== null) moveFocusToIndex(prev)
        return
      }
      if (event.key === 'Home') {
        const first = findNextFocusable(rows, 0, 1)
        event.preventDefault()
        if (first !== null) moveFocusToIndex(first)
        return
      }
      if (event.key === 'End') {
        const last = findNextFocusable(rows, rows.length - 1, -1)
        event.preventDefault()
        if (last !== null) moveFocusToIndex(last)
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
        if (landed !== null) moveFocusToIndex(landed)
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
      moveFocusToIndex,
      toggleFolder,
      expandedInlineKeys,
      onToggleInline,
      selection,
      canTick,
      toggleFolderTick,
    ],
  )

  const isRowSelected = (row: GitVisibleRow): boolean => {
    if (row.kind === 'section') return false
    if (selectedKey !== null) return selectedKey === row.key
    return row.kind === 'file' && selectedFilePath !== null && selectedFilePath === row.file.path
  }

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
          selected={isRowSelected(row)}
          checkState={checkState}
          onPick={onSelectKey}
          onToggleCollapse={toggleFolder}
          onToggleTick={toggleFolderTick}
        />
      )
    }

    const showCheckbox = !!selection && row.selectable && canTick(row.file)
    const checkState = showCheckbox ? selection.stateOf(row.file) : null
    const expanded = !!expandedInlineKeys?.has(row.entryKey) && !!renderInlineDiff

    return (
      <FileRow
        key={row.key}
        row={row}
        rowIndex={rowIndex}
        selected={isRowSelected(row)}
        checkState={checkState}
        expanded={expanded}
        onPick={onSelectKey}
        onOpenFile={onOpenFile}
        onToggleInline={onToggleInline}
        onToggleTick={selection?.onToggleFile}
        renderInlineDiff={renderInlineDiff}
        renderActions={renderFileActions}
        actionSlots={fileActionSlots}
        renderContextMenu={renderFileContextMenu}
        deferPaint={!virtualized}
      />
    )
  }

  return (
    <div
      ref={rootRef}
      role="tree"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={cn('kg-list kg-tree flex min-h-0 flex-1 flex-col', className)}
    >
      {useVirtual ? (
        <VirtualRows
          key={resetKey}
          count={rows.length}
          rowHeight={GIT_ROW_HEIGHT}
          scrollTo={reveal?.index ?? null}
          scrollKey={reveal?.seq ?? null}
          initialScroll={savedScroll}
          onScrollTop={handleVirtualScroll}
          glide={gitVirtualRowsGlide}
          className="flex-1 px-1.5 py-1"
        >
          {(index) => renderRow(rows[index]!, index, true)}
        </VirtualRows>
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
    </div>
  )
}

const FolderRow = memo(function FolderRow({
  row,
  rowIndex,
  selected,
  checkState,
  onPick,
  onToggleCollapse,
  onToggleTick,
}: {
  row: Extract<GitVisibleRow, { kind: 'folder' }>
  rowIndex: number
  selected: boolean
  checkState: CheckState | null
  onPick?: (key: string, file: ChangedFile | null) => void
  onToggleCollapse: (key: string, collapsed: boolean) => void
  onToggleTick: (files: readonly ChangedFile[]) => void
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
        style={depthStyle}
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest('[data-slot="checkbox"]')) {
            return
          }
          onPick?.(row.key, null)
          onToggleCollapse(row.key, !row.collapsed)
        }}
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
            onCheckedChange={() => onToggleTick(row.files)}
            className="kg-ck"
          />
        )}
        <GitRowMain title={row.path} onFocus={() => onPick?.(row.key, null)}>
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
  checkState,
  expanded,
  onPick,
  onOpenFile,
  onToggleInline,
  onToggleTick,
  renderInlineDiff,
  renderActions,
  actionSlots,
  renderContextMenu,
  deferPaint,
}: {
  row: Extract<GitVisibleRow, { kind: 'file' }>
  rowIndex: number
  selected: boolean
  checkState: CheckState | null
  expanded: boolean
  onPick?: (key: string, file: ChangedFile | null) => void
  onOpenFile?: (file: ChangedFile, options: { preview: boolean }) => void
  onToggleInline?: (file: ChangedFile) => void
  onToggleTick?: (file: ChangedFile, checked: boolean) => void
  renderInlineDiff?: (file: ChangedFile, panelId: string) => ReactNode
  renderActions?: (file: ChangedFile) => ReactNode
  actionSlots: 0 | 1 | 2 | 3
  renderContextMenu?: (file: ChangedFile, close: () => void) => ReactNode
  deferPaint: boolean
}) {
  const { t } = useTranslation('git')
  const panelId = useId()
  const [actionsMounted, setActionsMounted] = useState(expanded)
  if (expanded && !actionsMounted) setActionsMounted(true)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  const [contextAnchor, setContextAnchor] = useState<VirtualAnchor | null>(null)
  if (menuOpen && !menuMounted) setMenuMounted(true)

  const { file } = row
  const name = file.path.slice(file.path.lastIndexOf('/') + 1)
  const armActions = (): void => {
    if (!actionsMounted) setActionsMounted(true)
  }
  const depthStyle = row.inTree ? ({ '--kg-depth': row.depth } as CSSProperties) : undefined

  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    onPick?.(row.key, file)
    if (event.altKey && onToggleInline) {
      onToggleInline(file)
      return
    }
    onOpenFile?.(file, { preview: true })
  }

  const handleDoubleClick = (): void => {
    onPick?.(row.key, file)
    onOpenFile?.(file, { preview: false })
  }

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
          !menuMounted &&
          '[contain-intrinsic-size:auto_var(--git-row-height)] [content-visibility:auto] focus-within:[content-visibility:visible] hover:[content-visibility:visible]',
      )}
    >
      <div
        role="treeitem"
        aria-selected={selected}
        aria-current={selected || undefined}
        data-selected={selected || undefined}
        data-actions={menuOpen || undefined}
        style={depthStyle}
        onPointerEnter={armActions}
        onPointerDown={armActions}
        onFocus={armActions}
        onContextMenu={
          renderContextMenu
            ? (event) => {
                event.preventDefault()
                event.stopPropagation()
                onPick?.(row.key, file)
                setContextAnchor(pointAnchor(event.clientX, event.clientY))
                setMenuOpen(true)
              }
            : undefined
        }
        className={cn('kg-row', row.inTree && 'kg-tree__row')}
      >
        {row.inTree && <span className="kg-tree__car" aria-hidden />}
        {checkState !== null && (
          <Checkbox
            checked={checkState === 'on'}
            indeterminate={checkState === 'mixed'}
            aria-label={t('pane.changes.tick', { name })}
            onClick={(event) => event.stopPropagation()}
            onCheckedChange={(on) => onToggleTick?.(file, on)}
            className="kg-ck"
          />
        )}
        <GitRowMain
          aria-expanded={renderInlineDiff ? expanded : undefined}
          aria-controls={expanded ? panelId : undefined}
          title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
          onFocus={() => onPick?.(row.key, file)}
          onClick={handleClick}
          onDoubleClick={handleDoubleClick}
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
      {menuMounted && contextAnchor && renderContextMenu && (
        <DropdownMenu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onOpenChangeComplete={(open) => {
            if (!open) {
              setMenuMounted(false)
              setContextAnchor(null)
            }
          }}
        >
          <DropdownMenuContent
            anchor={contextAnchor}
            side="right"
            sideOffset={0}
            align="start"
            alignOffset={4}
            className={GIT_MENU_CLASS}
          >
            {renderContextMenu(file, () => setMenuOpen(false))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {expanded && renderInlineDiff && renderInlineDiff(file, panelId)}
    </div>
  )
})
