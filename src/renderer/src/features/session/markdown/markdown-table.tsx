import {
  Children,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  ArrowExpand01Icon,
  Cancel01Icon,
  Download01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
  type ExtraProps,
  type TableData,
} from 'streamdown'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { BlockAction, BlockCopy } from './block-frame'
import { downloadText } from './download'
import {
  applyTableColumnMarks,
  computeWeightedTableLayout,
  extractTableDataFromNode,
  pickSubrowColumns,
  tableRowSearchIndex,
  tableSize,
  type HastNode,
  type WeightedColumn,
} from './table-columns'

type Overflow = { left: boolean; right: boolean; clientWidth: number }

const DEFAULT_CONTAINER_WIDTH = 720
const DEFAULT_CELL_FONT_SIZE = 12.5
const MODAL_MAX_WIDTH = 1220
const MODAL_BODY_CHROME_PX = 52
const MODAL_MIN_WIDTH_PLAIN = 340
const MODAL_MIN_WIDTH_SEARCH = 520

const tableMeasures = new Map<Element, Set<() => void>>()
const tableInlineSizes = new Map<Element, number>()
let sharedTableObserver: ResizeObserver | null = null
const deferredTableMeasures = new Set<() => void>()
let stopTableResizeWatch: (() => void) | null = null

function observeTable(targets: Element[], onResize: () => void): () => void {
  if (typeof ResizeObserver !== 'function') return () => {}
  sharedTableObserver ??= new ResizeObserver((entries) => {
    const callbacks = new Set<() => void>()
    for (const entry of entries) {
      // Horizontal layout only depends on inline width; skip vertical-only growth while rows stream.
      const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      if (tableInlineSizes.get(entry.target) === width) continue
      tableInlineSizes.set(entry.target, width)
      const listeners = tableMeasures.get(entry.target)
      if (listeners) {
        for (const cb of listeners) callbacks.add(cb)
      }
    }
    if (callbacks.size === 0) return
    if (isShellResizing()) {
      for (const cb of callbacks) deferredTableMeasures.add(cb)
      stopTableResizeWatch ??= observeShellResize(null, (resizing) => {
        if (resizing) return
        stopTableResizeWatch?.()
        stopTableResizeWatch = null
        if (deferredTableMeasures.size === 0) return
        const batch = [...deferredTableMeasures]
        deferredTableMeasures.clear()
        for (const cb of batch) cb()
      })
      return
    }
    for (const cb of callbacks) cb()
  })
  let needsInitialTick = false
  for (const target of targets) {
    let listeners = tableMeasures.get(target)
    if (!listeners) {
      listeners = new Set()
      tableMeasures.set(target, listeners)
      sharedTableObserver.observe(target)
    } else {
      // Already observed by a sibling table sharing this host; schedule an initial read for this one.
      needsInitialTick = true
    }
    listeners.add(onResize)
  }
  const initialRaf = needsInitialTick ? requestAnimationFrame(onResize) : 0
  return () => {
    if (initialRaf !== 0) cancelAnimationFrame(initialRaf)
    deferredTableMeasures.delete(onResize)
    for (const target of targets) {
      const listeners = tableMeasures.get(target)
      if (!listeners) continue
      listeners.delete(onResize)
      if (listeners.size === 0) {
        sharedTableObserver?.unobserve(target)
        tableMeasures.delete(target)
        tableInlineSizes.delete(target)
      }
    }
    if (tableMeasures.size === 0 && sharedTableObserver) {
      sharedTableObserver.disconnect()
      sharedTableObserver = null
      stopTableResizeWatch?.()
      stopTableResizeWatch = null
    }
  }
}

function measureContentWidth(el: HTMLElement): number {
  const style = getComputedStyle(el)
  const padX =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
  return Math.max(240, Math.floor(el.clientWidth - padX))
}

/**
 * Tracks the available column width from the table frame's parent block and the active prose font
 * size via the shared ResizeObserver, avoiding synchronous mount-time layout reads.
 */
function useContainerMetrics(frameRef: React.RefObject<HTMLDivElement | null>): {
  width: number
  fontSizePx: number
} {
  const [metrics, setMetrics] = useState({
    width: DEFAULT_CONTAINER_WIDTH,
    fontSizePx: DEFAULT_CELL_FONT_SIZE,
  })
  useEffect(() => {
    const frame = frameRef.current
    const host = frame?.parentElement
    if (!frame || !host) return
    const measure = () => {
      const nextWidth = measureContentWidth(host)
      const proseSize = Number.parseFloat(getComputedStyle(frame).fontSize)
      const nextFont = Number.isFinite(proseSize)
        ? Math.max(10.5, proseSize - 1.5)
        : DEFAULT_CELL_FONT_SIZE
      setMetrics((prev) =>
        Math.abs(prev.width - nextWidth) < 4 && Math.abs(prev.fontSizePx - nextFont) < 0.4
          ? prev
          : { width: nextWidth, fontSizePx: nextFont },
      )
    }
    return observeTable([host], measure)
  }, [frameRef])
  return metrics
}

/**
 * Tracks horizontal scroll edges and visible client width so edge fades and sticky column 0 stay
 * accurate without reading scrollWidth synchronously during commit.
 */
function useOverflow(ref: React.RefObject<HTMLElement | null>, depsKey: string): Overflow {
  const [overflow, setOverflow] = useState<Overflow>({
    left: false,
    right: false,
    clientWidth: DEFAULT_CONTAINER_WIDTH,
  })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    const measure = () => {
      const max = el.scrollWidth - el.clientWidth
      const next: Overflow = {
        left: el.scrollLeft > 1,
        right: el.scrollLeft < max - 1,
        clientWidth: el.clientWidth,
      }
      setOverflow((o) =>
        o.left === next.left && o.right === next.right && o.clientWidth === next.clientWidth
          ? o
          : next,
      )
    }
    const onScroll = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        measure()
      })
    }
    const targets: Element[] = [el]
    if (el.firstElementChild) targets.push(el.firstElementChild)
    const stopObserving = observeTable(targets, measure)
    el.addEventListener('scroll', onScroll, { passive: true })
    const raf = requestAnimationFrame(measure)
    return () => {
      cancelAnimationFrame(raf)
      if (frame !== 0) cancelAnimationFrame(frame)
      stopObserving()
      el.removeEventListener('scroll', onScroll)
    }
  }, [ref, depsKey])
  return overflow
}

type TableElementProps = {
  children?: ReactNode
  node?: HastNode
  className?: string
  'data-streamdown'?: string
}

type TableElement = ReactElement<TableElementProps>

function isTableElement(child: unknown): child is TableElement {
  return isValidElement<TableElementProps>(child)
}

function elementTag(el: TableElement): string | null {
  if (typeof el.type === 'string') return el.type.toLowerCase()
  const hastTag = el.props.node?.tagName
  if (typeof hastTag === 'string') return hastTag.toLowerCase()
  const sd = el.props['data-streamdown']
  if (sd === 'table-header') return 'thead'
  if (sd === 'table-body') return 'tbody'
  if (sd === 'table-row') return 'tr'
  if (sd === 'table-header-cell') return 'th'
  if (sd === 'table-cell') return 'td'
  return null
}

function childElements(node: ReactNode, expectedTag: string): TableElement[] {
  const out: TableElement[] = []
  for (const child of Children.toArray(node)) {
    if (isTableElement(child) && elementTag(child) === expectedTag) out.push(child)
  }
  return out
}

interface DecomposedTable {
  headerEl: TableElement
  headerRowEl: TableElement
  headerCells: TableElement[]
  bodyRows: { rowEl: TableElement; cells: TableElement[] }[]
}

/**
 * Extracts Streamdown's rendered header and body cell elements while preserving all rich React
 * descendants (inline code, file links, math, confirmed web links) intact.
 */
function decomposeTableChildren(children: ReactNode): DecomposedTable | null {
  const sections = Children.toArray(children).filter(isTableElement)
  const thead = sections.find((el) => elementTag(el) === 'thead')
  const tbodies = sections.filter((el) => elementTag(el) === 'tbody')
  if (!thead || tbodies.length === 0) return null

  const headerRow = childElements(thead.props.children, 'tr')[0]
  if (!headerRow) return null
  const headerCells = childElements(headerRow.props.children, 'th')
  if (headerCells.length === 0) return null

  const bodyRows: { rowEl: TableElement; cells: TableElement[] }[] = []
  for (const tbody of tbodies) {
    for (const rowEl of childElements(tbody.props.children, 'tr')) {
      bodyRows.push({ rowEl, cells: childElements(rowEl.props.children, 'td') })
    }
  }
  return { headerEl: thead, headerRowEl: headerRow, headerCells, bodyRows }
}

function canPinFirstColumn(cols: readonly WeightedColumn[], overflow: Overflow): boolean {
  if (!overflow.left && !overflow.right) return false
  if (cols.length < 3) return false
  const firstWidth = cols[0]?.widthPx ?? 0
  return firstWidth > 0 && overflow.clientWidth > 0 && firstWidth <= overflow.clientWidth * 0.36
}

function TableColgroup({ cols }: { cols: readonly WeightedColumn[] }) {
  if (cols.length === 0) return null
  return (
    <colgroup>
      {cols.map((col) => (
        <col key={col.index} style={{ width: `${col.widthPx}px` }} />
      ))}
    </colgroup>
  )
}

function TableExpandDialog({
  node,
  children,
  decomposed,
  tableData,
  cellFontSize,
  className,
  onClose,
}: {
  node: HastNode | undefined
  children: ReactNode
  decomposed: DecomposedTable | null
  tableData: () => TableData | null
  cellFontSize: number
  className?: string
  onClose: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const bodyRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const [query, setQuery] = useState('')
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => {
      const next = window.innerWidth
      setViewportWidth((prev) => (Math.abs(prev - next) < 4 ? prev : next))
    }
    window.addEventListener('resize', onResize, { passive: true })
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const size = useMemo(() => tableSize(node), [node])
  const showSearch = decomposed !== null && size.rows >= 3
  const maxDialogWidth = Math.max(320, Math.min(Math.round(viewportWidth * 0.92), MODAL_MAX_WIDTH))
  const maxContentWidth = Math.max(260, maxDialogWidth - MODAL_BODY_CHROME_PX)
  const searchIndex = useMemo(() => tableRowSearchIndex(node), [node])
  const terms = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query])

  const filteredRowIndices = useMemo(() => {
    if (!decomposed || terms.length === 0) return null
    const matched: number[] = []
    for (let i = 0; i < decomposed.bodyRows.length; i++) {
      const text = searchIndex[i] ?? ''
      if (terms.every((term) => text.includes(term))) matched.push(i)
    }
    return matched
  }, [decomposed, searchIndex, terms])

  const layout = useMemo(
    () =>
      computeWeightedTableLayout(node, maxContentWidth, {
        fontSizePx: cellFontSize + 0.5,
      }),
    [node, maxContentWidth, cellFontSize],
  )

  const minDialogWidth = showSearch ? MODAL_MIN_WIDTH_SEARCH : MODAL_MIN_WIDTH_PLAIN
  const dialogWidth = Math.min(
    maxDialogWidth,
    Math.max(
      minDialogWidth,
      layout.cols.length > 0 ? layout.tableWidthPx + MODAL_BODY_CHROME_PX : minDialogWidth,
    ),
  )

  const layoutKey = `${dialogWidth}:${layout.tableWidthPx}:${filteredRowIndices?.length ?? size.rows}`
  const overflow = useOverflow(bodyRef, layoutKey)
  const stickyFirst = canPinFirstColumn(layout.cols, overflow)

  useLayoutEffect(() => {
    const el = tableRef.current
    if (!el || layout.cols.length === 0) return
    applyTableColumnMarks(el, layout.cols)
  }, [layout.cols, children, filteredRowIndices])

  const shownCount = filteredRowIndices ? filteredRowIndices.length : size.rows
  const rowsLabel = t('session:block.rows', { count: size.rows })
  const colsLabel = t('session:block.columns', { count: size.columns })
  const sizeSummary =
    filteredRowIndices !== null
      ? `${t('session:block.tableFilteredCount', { shown: shownCount, total: size.rows })} · ${colsLabel}`
      : t('session:block.tableSize', { rows: rowsLabel, columns: colsLabel })

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="table-expand-dialog"
        style={{ width: `${dialogWidth}px` }}
      >
        <div data-table-modal-head="">
          <div data-table-modal-title="">
            <DialogTitle className="font-sans text-ui font-semibold">
              {t('session:block.tableDialogTitle')}
            </DialogTitle>
            <span data-table-modal-dim="">{sizeSummary}</span>
          </div>
          <div data-table-modal-actions="">
            {showSearch && (
              <div data-table-modal-search="">
                <HugeiconsIcon icon={Search01Icon} strokeWidth={1.9} aria-hidden />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && query !== '') {
                      event.stopPropagation()
                      setQuery('')
                    }
                  }}
                  placeholder={t('session:block.filterTable')}
                  aria-label={t('session:block.filterTable')}
                />
              </div>
            )}
            <BlockCopy
              label={t('session:block.copyMarkdown')}
              text={() => {
                const d = tableData()
                return d ? tableDataToMarkdown(d) : ''
              }}
            />
            <BlockAction
              label={t('session:block.downloadCsv')}
              onClick={() => {
                const d = tableData()
                if (d) downloadText(tableDataToCSV(d), 'table.csv', 'text/csv')
              }}
            >
              <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
            </BlockAction>
            <DialogClose
              render={
                <Button
                  variant="quiet"
                  size="icon-sm"
                  className="block-frame-action"
                  aria-label={t('common:actions.close')}
                />
              }
            >
              <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} aria-hidden />
            </DialogClose>
          </div>
        </div>
        <div
          ref={bodyRef}
          data-table-modal-body=""
          data-sticky-first={stickyFirst || undefined}
          data-scrolled-x={(stickyFirst && overflow.left) || undefined}
          className="markdown"
        >
          {filteredRowIndices !== null && filteredRowIndices.length === 0 ? (
            <div data-table-modal-empty="">{t('session:block.noMatchingRows')}</div>
          ) : (
            <table
              ref={tableRef}
              data-streamdown="table"
              data-weighted={layout.cols.length > 0 ? '' : undefined}
              className={className}
              style={layout.cols.length > 0 ? { width: `${layout.tableWidthPx}px` } : undefined}
            >
              <TableColgroup cols={layout.cols} />
              {filteredRowIndices && decomposed ? (
                <>
                  {decomposed.headerEl}
                  <tbody data-streamdown="table-body">
                    {filteredRowIndices.map(
                      (rowIndex) => decomposed.bodyRows[rowIndex]?.rowEl ?? null,
                    )}
                  </tbody>
                </>
              ) : (
                children
              )}
            </table>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * A borderless magazine-style table with whole-table square-root weighted column budgets,
 * automatic sub-row demotion for oversized notes columns on crowded wide tables, sticky first
 * column during horizontal scroll, and an expand dialog alongside copy/CSV actions.
 */
export function MarkdownTable({ node, children, className }: ComponentProps<'table'> & ExtraProps) {
  const { t } = useTranslation('session')
  const frameRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)

  const hastNode = node as HastNode | undefined
  const { width: containerWidth, fontSizePx } = useContainerMetrics(frameRef)

  const decomposed = useMemo(() => decomposeTableChildren(children), [children])
  const hastData = useMemo(() => extractTableDataFromNode(hastNode), [hastNode])
  const subrow = useMemo(
    () => pickSubrowColumns(hastNode, containerWidth, fontSizePx),
    [hastNode, containerWidth, fontSizePx],
  )
  const useSubrow = decomposed !== null && subrow.demotedIndices.length > 0

  const layout = useMemo(
    () =>
      computeWeightedTableLayout(hastNode, containerWidth, {
        columnIndices: useSubrow ? subrow.mainIndices : undefined,
        fontSizePx,
        stretchToContainer: useSubrow,
      }),
    [hastNode, containerWidth, useSubrow, subrow.mainIndices, fontSizePx],
  )

  const layoutKey = `${layout.tableWidthPx}:${useSubrow ? subrow.demotedIndices.join(',') : 'flat'}`
  const overflow = useOverflow(scrollerRef, layoutKey)
  const scrollable = overflow.left || overflow.right
  const stickyFirst = canPinFirstColumn(layout.cols, overflow)

  useLayoutEffect(() => {
    const el = tableRef.current
    if (!el || layout.cols.length === 0) return
    applyTableColumnMarks(el, layout.cols)
  }, [layout.cols, useSubrow, children])

  const getTableData = (): TableData | null => {
    if (hastData) return hastData
    return tableRef.current ? extractTableDataFromElement(tableRef.current) : null
  }

  const tableStyle: CSSProperties | undefined =
    layout.cols.length > 0
      ? ({
          width: `${layout.tableWidthPx}px`,
          ...(useSubrow ? { '--table-subrow-max': `${Math.max(220, containerWidth - 4)}px` } : {}),
        } as CSSProperties)
      : undefined

  return (
    <div ref={frameRef} data-table-frame="">
      <div
        ref={scrollerRef}
        data-table-scroll=""
        data-fade-left={(!stickyFirst && overflow.left) || undefined}
        data-fade-right={overflow.right || undefined}
        data-sticky-first={stickyFirst || undefined}
        data-scrolled-x={(stickyFirst && overflow.left) || undefined}
        tabIndex={scrollable ? 0 : undefined}
      >
        <table
          ref={tableRef}
          data-streamdown="table"
          data-weighted={layout.cols.length > 0 ? '' : undefined}
          data-subrow-table={useSubrow ? '' : undefined}
          className={className}
          style={tableStyle}
        >
          <TableColgroup cols={layout.cols} />
          {useSubrow && decomposed ? (
            <>
              <thead data-streamdown="table-header">
                <tr data-streamdown="table-row">
                  {subrow.mainIndices.map(
                    (colIdx) =>
                      decomposed.headerCells[colIdx] ?? (
                        <th key={colIdx} data-streamdown="table-header-cell" />
                      ),
                  )}
                </tr>
              </thead>
              {decomposed.bodyRows.map((row, rowIndex) => {
                const detailItems = subrow.demotedIndices
                  .map((colIdx) => {
                    const cellEl = row.cells[colIdx]
                    const rawText = hastData?.rows[rowIndex]?.[colIdx] ?? ''
                    if (!cellEl || rawText === '') return null
                    const label = hastData?.headers[colIdx] ?? ''
                    return { colIdx, label, content: cellEl.props.children }
                  })
                  .filter((item): item is NonNullable<typeof item> => item !== null)
                return (
                  <tbody key={row.rowEl.key ?? rowIndex} data-table-row-group="">
                    <tr data-streamdown="table-row" data-subrow-main="">
                      {subrow.mainIndices.map(
                        (colIdx) =>
                          row.cells[colIdx] ?? <td key={colIdx} data-streamdown="table-cell" />,
                      )}
                    </tr>
                    {detailItems.length > 0 && (
                      <tr data-subrow-detail="">
                        <td colSpan={subrow.mainIndices.length} data-subrow-cell="">
                          <div data-subrow-stack="">
                            {detailItems.map((item) => (
                              <div key={item.colIdx} data-subrow-note="">
                                {item.label !== '' && (
                                  <span data-subrow-label="">{item.label}</span>
                                )}
                                <span data-subrow-text="">{item.content}</span>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </tbody>
                )
              })}
            </>
          ) : (
            children
          )}
        </table>
      </div>
      <div data-table-tools="">
        <BlockAction label={t('block.expandTable')} onClick={() => setExpanded(true)}>
          <HugeiconsIcon icon={ArrowExpand01Icon} strokeWidth={1.9} aria-hidden />
        </BlockAction>
        <BlockCopy
          label={t('block.copyMarkdown')}
          text={() => {
            const d = getTableData()
            return d ? tableDataToMarkdown(d) : ''
          }}
        />
        <BlockAction
          label={t('block.downloadCsv')}
          onClick={() => {
            const d = getTableData()
            if (d) downloadText(tableDataToCSV(d), 'table.csv', 'text/csv')
          }}
        >
          <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
        </BlockAction>
      </div>
      {expanded && (
        <TableExpandDialog
          node={hastNode}
          decomposed={decomposed}
          tableData={getTableData}
          cellFontSize={fontSizePx}
          className={className}
          onClose={() => setExpanded(false)}
        >
          {children}
        </TableExpandDialog>
      )}
    </div>
  )
}
