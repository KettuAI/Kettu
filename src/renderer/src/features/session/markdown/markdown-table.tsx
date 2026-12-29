import {
  Children,
  cloneElement,
  isValidElement,
  useEffect,
  useId,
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
  Download01Icon,
  Search01Icon,
  Tick02Icon,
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { copyOrTell } from '@renderer/lib/clipboard'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { BlockAction, BlockCopy } from './block-frame'
import { downloadText } from './download'
import {
  applyTableColumnMarks,
  computeWeightedTableLayout,
  extractTableDataFromNode,
  hasPicture,
  pickSubrowColumns,
  tableRowSearchIndex,
  tableSize,
  type HastNode,
  type WeightedColumn,
} from './table-columns'

type Overflow = { left: boolean; right: boolean; clientWidth: number }

const DEFAULT_CONTAINER_WIDTH = 720
const DEFAULT_CELL_FONT_SIZE = 12.5
const MODAL_MAX_WIDTH = 1080
const MODAL_BODY_CHROME_PX = 48

interface ObservedInlineSize {
  border: number
  content: number
}

const tableMeasures = new Map<Element, Set<() => void>>()
const tableInlineSizes = new Map<Element, ObservedInlineSize>()
const tableContainerListeners = new Set<() => void>()
const hostPadXCache = new WeakMap<HTMLElement, { envKey: string; padX: number }>()
const frameFontSizeCache = new WeakMap<HTMLElement, { envKey: string; fontSizePx: number }>()
const hostFontSizeCache = new WeakMap<HTMLElement, { envKey: string; fontSizePx: number }>()
const scopeFontSizeCache = new Map<string, number>()
let lastTableMetrics: { envKey: string; width: number; fontSizePx: number } | null = null
let sharedTableObserver: ResizeObserver | null = null
const deferredTableMeasures = new Set<() => void>()
const pendingInitialTableTicks = new Set<() => void>()
let initialTableTickRaf = 0
let stopTableResizeWatch: (() => void) | null = null
let tableThemeVersion = 0
let stopThemeStyleWatch: (() => void) | null = null

function scheduleInitialTableTick(cb: () => void): void {
  pendingInitialTableTicks.add(cb)
  if (initialTableTickRaf !== 0) return
  initialTableTickRaf = requestAnimationFrame(() => {
    initialTableTickRaf = 0
    if (pendingInitialTableTicks.size === 0) return
    const batch = [...pendingInitialTableTicks]
    pendingInitialTableTicks.clear()
    for (const fn of batch) fn()
  })
}

function tableEnvSignature(): string {
  if (typeof document === 'undefined') return ''
  const root = document.documentElement
  return [
    root.dataset.uiSize ?? '',
    root.dataset.textSize ?? '',
    root.dataset.codeSize ?? '',
    root.style.getPropertyValue('--zoom'),
    root.hasAttribute('data-installed-theme') ? '1' : '0',
    root.getAttribute('data-theme') ?? '',
    root.getAttribute('data-font-prose') ?? '',
    root.getAttribute('data-font-ui') ?? '',
    String(tableThemeVersion),
  ].join('|')
}

function subscribeTableTheme(cb: () => void): () => void {
  tableContainerListeners.add(cb)
  stopThemeStyleWatch ??= onThemeStyleChange(() => {
    tableThemeVersion += 1
    scopeFontSizeCache.clear()
    lastTableMetrics = null
    for (const listener of [...tableContainerListeners]) listener()
  })
  return () => {
    tableContainerListeners.delete(cb)
    if (tableContainerListeners.size === 0 && stopThemeStyleWatch) {
      stopThemeStyleWatch()
      stopThemeStyleWatch = null
    }
  }
}

function observeTable(targets: Element[], onResize: () => void): () => void {
  if (typeof ResizeObserver !== 'function') return () => {}
  sharedTableObserver ??= new ResizeObserver((entries) => {
    const callbacks = new Set<() => void>()
    for (const entry of entries) {
      // Horizontal layout only depends on inline width; skip vertical-only growth while rows stream.
      const border = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      const content = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      const prev = tableInlineSizes.get(entry.target)
      if (prev && prev.border === border && prev.content === content) continue
      tableInlineSizes.set(entry.target, { border, content })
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
    } else if (tableInlineSizes.has(target)) {
      // Only tick when ResizeObserver has already delivered this target's size; otherwise the
      // pending initial observation will notify all sibling listeners in one batch without DOM reads.
      needsInitialTick = true
    }
    listeners.add(onResize)
  }
  if (needsInitialTick) scheduleInitialTableTick(onResize)
  return () => {
    pendingInitialTableTicks.delete(onResize)
    if (pendingInitialTableTicks.size === 0 && initialTableTickRaf !== 0) {
      cancelAnimationFrame(initialTableTickRaf)
      initialTableTickRaf = 0
    }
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

function cachedPadX(el: HTMLElement, envKey: string): number {
  const cached = hostPadXCache.get(el)
  if (cached && cached.envKey === envKey) return cached.padX
  const style = getComputedStyle(el)
  const padX =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
  hostPadXCache.set(el, { envKey, padX })
  return padX
}

function measureContentWidth(el: HTMLElement, envKey: string): number | null {
  const observed = tableInlineSizes.get(el)
  if (observed) {
    // Hidden/collapsed hosts (e.g. offscreen kept slots) report 0; ignore without forcing layout.
    if (observed.content <= 0) return null
    return Math.max(240, Math.floor(observed.content))
  }
  if (typeof ResizeObserver === 'function') return null
  const width = el.clientWidth - cachedPadX(el, envKey)
  return width > 0 ? Math.max(240, Math.floor(width)) : null
}

function tableFontScope(frame: HTMLElement): string | null {
  if (
    typeof document !== 'undefined' &&
    document.documentElement.hasAttribute('data-installed-theme')
  ) {
    return null
  }
  if (frame.closest('[data-table-modal-body]')) return 'modal'
  if (frame.closest('.kd-prose')) return 'doc'
  if (frame.closest('.ks-thread')) return 'thread'
  return null
}

function measureCellFontSize(frame: HTMLElement, host: HTMLElement, envKey: string): number {
  const cachedFrame = frameFontSizeCache.get(frame)
  if (cachedFrame && cachedFrame.envKey === envKey) return cachedFrame.fontSizePx
  const cachedHost = hostFontSizeCache.get(host)
  if (cachedHost && cachedHost.envKey === envKey) {
    frameFontSizeCache.set(frame, cachedHost)
    return cachedHost.fontSizePx
  }
  const scope = tableFontScope(frame)
  const scopeKey = scope ? `${envKey}|${scope}` : null
  if (scopeKey) {
    const cachedScope = scopeFontSizeCache.get(scopeKey)
    if (cachedScope !== undefined) {
      const entry = { envKey, fontSizePx: cachedScope }
      hostFontSizeCache.set(host, entry)
      frameFontSizeCache.set(frame, entry)
      return cachedScope
    }
  }
  const proseSize = Number.parseFloat(getComputedStyle(frame).fontSize)
  const fontSizePx = Number.isFinite(proseSize)
    ? Math.max(10.5, proseSize - 1.5)
    : DEFAULT_CELL_FONT_SIZE
  const entry = { envKey, fontSizePx }
  hostFontSizeCache.set(host, entry)
  frameFontSizeCache.set(frame, entry)
  if (scopeKey && Number.isFinite(proseSize)) {
    if (scopeFontSizeCache.size > 16) scopeFontSizeCache.clear()
    scopeFontSizeCache.set(scopeKey, fontSizePx)
  }
  return fontSizePx
}

/**
 * Tracks the available column width from the table frame's parent block and the active prose font
 * size via the shared ResizeObserver, avoiding synchronous mount-time layout reads.
 */
function useContainerMetrics(frameRef: React.RefObject<HTMLDivElement | null>): {
  width: number
  fontSizePx: number
  measured: boolean
} {
  const [metrics, setMetrics] = useState(() => {
    const envKey = tableEnvSignature()
    if (lastTableMetrics && lastTableMetrics.envKey === envKey) {
      return {
        width: lastTableMetrics.width,
        fontSizePx: lastTableMetrics.fontSizePx,
        measured: false,
      }
    }
    return {
      width: DEFAULT_CONTAINER_WIDTH,
      fontSizePx: DEFAULT_CELL_FONT_SIZE,
      measured: false,
    }
  })
  useEffect(() => {
    const frame = frameRef.current
    const host = frame?.parentElement
    if (!frame || !host) return
    const measure = () => {
      const envKey = tableEnvSignature()
      const nextWidth = measureContentWidth(host, envKey)
      if (nextWidth === null) return
      const nextFont = measureCellFontSize(frame, host, envKey)
      if (!frame.closest('[data-table-modal-body]')) {
        lastTableMetrics = { envKey, width: nextWidth, fontSizePx: nextFont }
      }
      setMetrics((prev) =>
        prev.measured &&
        Math.abs(prev.width - nextWidth) < 4 &&
        Math.abs(prev.fontSizePx - nextFont) < 0.4
          ? prev
          : { width: nextWidth, fontSizePx: nextFont, measured: true },
      )
    }
    const stopObserving = observeTable([host], measure)
    const stopTheme = subscribeTableTheme(measure)
    return () => {
      stopTheme()
      stopObserving()
    }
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
  const scrolledRef = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    const isModal = el.hasAttribute('data-table-modal-body')
    const measure = (forceDomRead: boolean) => {
      const child = el.firstElementChild
      const elSize = tableInlineSizes.get(el)
      const childSize = child ? tableInlineSizes.get(child) : undefined
      let next: Overflow
      if (!forceDomRead && !isModal && typeof ResizeObserver === 'function') {
        if (!elSize || (child && !childSize)) return
        if (elSize.content <= 0) return
        const clientWidth = Math.round(elSize.content)
        const scrollWidth = childSize
          ? Math.max(clientWidth, Math.round(childSize.border))
          : clientWidth
        const max = scrollWidth - clientWidth
        if (max <= 1) {
          scrolledRef.current = false
          next = { left: false, right: false, clientWidth }
        } else if (!scrolledRef.current) {
          next = { left: false, right: true, clientWidth }
        } else {
          const scrollLeft = el.scrollLeft
          if (scrollLeft <= 1) scrolledRef.current = false
          next = {
            left: scrollLeft > 1,
            right: scrollLeft < max - 1,
            clientWidth,
          }
        }
      } else {
        const clientWidth = el.clientWidth
        const max = el.scrollWidth - clientWidth
        const scrollLeft = el.scrollLeft
        if (scrollLeft <= 1) scrolledRef.current = false
        next = {
          left: scrollLeft > 1,
          right: scrollLeft < max - 1,
          clientWidth,
        }
      }
      setOverflow((o) =>
        o.left === next.left && o.right === next.right && o.clientWidth === next.clientWidth
          ? o
          : next,
      )
    }
    const onResize = () => measure(false)
    const onScroll = () => {
      scrolledRef.current = true
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        measure(true)
      })
    }
    const targets: Element[] = [el]
    if (el.firstElementChild) targets.push(el.firstElementChild)
    const stopObserving = observeTable(targets, onResize)
    el.addEventListener('scroll', onScroll, { passive: true })
    const raf =
      typeof ResizeObserver !== 'function' ? requestAnimationFrame(() => measure(true)) : 0
    return () => {
      if (raf !== 0) cancelAnimationFrame(raf)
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
  id?: string
  scope?: string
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
  const [copiedMarkdown, setCopiedMarkdown] = useState(false)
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
  const maxDialogWidth = Math.max(320, Math.min(viewportWidth - 64, MODAL_MAX_WIDTH))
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

  const layoutKey = `${maxDialogWidth}:${layout.tableWidthPx}:${filteredRowIndices?.length ?? size.rows}`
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

  const copyMarkdown = (): void => {
    const d = tableData()
    if (!d) return
    void copyOrTell(tableDataToMarkdown(d), () => {
      setCopiedMarkdown(true)
      setTimeout(() => setCopiedMarkdown(false), 1500)
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="viewer" showCloseButton className="table-expand-dialog">
        <DialogHeader>
          <DialogTitle>{t('session:block.tableDialogTitle')}</DialogTitle>
          <DialogDescription className="tabular">{sizeSummary}</DialogDescription>
        </DialogHeader>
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
        <DialogFooter>
          <Button variant="outline" size="md" onClick={copyMarkdown}>
            {copiedMarkdown && (
              <HugeiconsIcon icon={Tick02Icon} strokeWidth={1.9} data-icon="inline-start" />
            )}
            {copiedMarkdown ? t('common:actions.copied') : t('session:block.copyMarkdown')}
          </Button>
          <Button
            variant="outline"
            size="md"
            onClick={() => {
              const d = tableData()
              if (d) downloadText(tableDataToCSV(d), 'table.csv', 'text/csv')
            }}
          >
            {t('session:block.downloadCsv')}
          </Button>
        </DialogFooter>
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
  const tableId = useId()
  const frameRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [lastDemoted, setLastDemoted] = useState<boolean | undefined>(undefined)

  const hastNode = node as HastNode | undefined
  const { width: containerWidth, fontSizePx, measured } = useContainerMetrics(frameRef)

  const decomposed = useMemo(() => decomposeTableChildren(children), [children])
  const hastData = useMemo(() => extractTableDataFromNode(hastNode), [hastNode])
  const subrow = useMemo(
    () =>
      pickSubrowColumns(hastNode, containerWidth, fontSizePx, {
        previouslyDemoted: measured ? lastDemoted : undefined,
      }),
    [hastNode, containerWidth, fontSizePx, measured, lastDemoted],
  )
  const isDemoted = subrow.demotedIndices.length > 0
  if (measured && lastDemoted !== isDemoted) {
    setLastDemoted(isDemoted)
  }
  const useSubrow = decomposed !== null && isDemoted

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
                  {subrow.mainIndices.map((colIdx) => {
                    const headerCell = decomposed.headerCells[colIdx]
                    if (!headerCell) {
                      return <th key={colIdx} scope="col" data-streamdown="table-header-cell" />
                    }
                    return headerCell.props.scope
                      ? headerCell
                      : cloneElement(headerCell, { scope: 'col' })
                  })}
                </tr>
                <tr data-subrow-detail="">
                  <td colSpan={subrow.mainIndices.length} data-subrow-cell="">
                    <div data-subrow-legend="">
                      {subrow.demotedIndices.map((colIdx) => {
                        const label = hastData?.headers[colIdx] ?? ''
                        return label === '' ? null : (
                          <span key={colIdx} data-subrow-label="">
                            {label}
                          </span>
                        )
                      })}
                      <span>{t('block.foldedColumns')}</span>
                    </div>
                  </td>
                </tr>
              </thead>
              {decomposed.bodyRows.map((row, rowIndex) => {
                const detailItems = subrow.demotedIndices
                  .map((colIdx) => {
                    const cellEl = row.cells[colIdx]
                    const rawText = hastData?.rows[rowIndex]?.[colIdx] ?? ''
                    if (!cellEl || (rawText === '' && !hasPicture(cellEl.props.node))) return null
                    const label = hastData?.headers[colIdx] ?? ''
                    const labelId = label !== '' ? `${tableId}-r${rowIndex}-c${colIdx}` : undefined
                    return { colIdx, label, labelId, content: cellEl.props.children }
                  })
                  .filter((item): item is NonNullable<typeof item> => item !== null)
                const firstMainIdx = subrow.mainIndices[0]
                const firstMainCell =
                  firstMainIdx !== undefined ? row.cells[firstMainIdx] : undefined
                const rowKeyId =
                  detailItems.length > 0
                    ? (firstMainCell?.props.id ?? `${tableId}-r${rowIndex}-key`)
                    : undefined
                const detailLabelIds =
                  detailItems
                    .map((item) => item.labelId)
                    .filter((id): id is string => id !== undefined)
                    .join(' ') || undefined
                return (
                  <tbody key={row.rowEl.key ?? rowIndex} data-table-row-group="">
                    <tr data-streamdown="table-row" data-subrow-main="">
                      {subrow.mainIndices.map((colIdx, pos) => {
                        const cell = row.cells[colIdx]
                        if (pos === 0 && rowKeyId) {
                          if (!cell) {
                            return <td key={colIdx} id={rowKeyId} data-streamdown="table-cell" />
                          }
                          return cell.props.id ? cell : cloneElement(cell, { id: rowKeyId })
                        }
                        return cell ?? <td key={colIdx} data-streamdown="table-cell" />
                      })}
                    </tr>
                    {detailItems.length > 0 && (
                      <tr data-subrow-detail="" aria-labelledby={rowKeyId}>
                        <td
                          colSpan={subrow.mainIndices.length}
                          data-subrow-cell=""
                          aria-labelledby={detailLabelIds}
                        >
                          <dl data-subrow-stack="">
                            {detailItems.map((item) => (
                              <div key={item.colIdx} data-subrow-note="">
                                {item.label !== '' && (
                                  <dt id={item.labelId} data-subrow-label="">
                                    {item.label}
                                  </dt>
                                )}
                                <dd data-subrow-text="" aria-labelledby={item.labelId}>
                                  {item.content}
                                </dd>
                              </div>
                            ))}
                          </dl>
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
