import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import { Download01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
  type ExtraProps,
} from 'streamdown'
import { BlockAction, BlockCopy } from './block-frame'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { downloadText } from './download'
import { applyTableColumnMarks, numericColumns, tableColumnLayouts } from './table-columns'

type Overflow = { left: boolean; right: boolean }

const tableMeasures = new Map<Element, () => void>()
const tableInlineSizes = new Map<Element, number>()
let sharedTableObserver: ResizeObserver | null = null
const deferredTableMeasures = new Set<() => void>()
let stopTableResizeWatch: (() => void) | null = null

function observeTable(targets: Element[], onResize: () => void): () => void {
  sharedTableObserver ??= new ResizeObserver((entries) => {
    const callbacks = new Set<() => void>()
    for (const entry of entries) {
      // Horizontal overflow only depends on inline width; skip vertical-only growth while rows stream.
      const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      if (tableInlineSizes.get(entry.target) === width) continue
      tableInlineSizes.set(entry.target, width)
      const cb = tableMeasures.get(entry.target)
      if (cb) callbacks.add(cb)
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
  for (const target of targets) {
    tableMeasures.set(target, onResize)
    sharedTableObserver.observe(target)
  }
  return () => {
    deferredTableMeasures.delete(onResize)
    for (const target of targets) {
      sharedTableObserver?.unobserve(target)
      tableMeasures.delete(target)
      tableInlineSizes.delete(target)
    }
    if (tableMeasures.size === 0 && sharedTableObserver) {
      sharedTableObserver.disconnect()
      sharedTableObserver = null
      stopTableResizeWatch?.()
      stopTableResizeWatch = null
    }
  }
}

/**
 * Which sides of a scrolled box hide content, so they fade. Defers initial measurement to the
 * shared ResizeObserver callback (which runs after layout before paint) instead of reading
 * scrollWidth synchronously inside useLayoutEffect, preventing layout thrashing when many tables
 * mount in one commit.
 */
function useOverflow(ref: React.RefObject<HTMLElement | null>): Overflow {
  const [overflow, setOverflow] = useState<Overflow>({ left: false, right: false })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    const measure = () => {
      const max = el.scrollWidth - el.clientWidth
      const next = { left: el.scrollLeft > 1, right: el.scrollLeft < max - 1 }
      setOverflow((o) => (o.left === next.left && o.right === next.right ? o : next))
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
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      stopObserving()
      el.removeEventListener('scroll', onScroll)
    }
  }, [ref])
  return overflow
}

/**
 * A borderless magazine-style table: numeric columns align right, hovered rows tint subtly, wide
 * tables scroll sideways with fading edges, and copy/CSV actions sit quietly below the bottom rule
 * on the right, revealing on hover without ever overlapping table cells.
 */
export function MarkdownTable({ node, children, className }: ComponentProps<'table'> & ExtraProps) {
  const { t } = useTranslation('session')
  const table = useRef<HTMLTableElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const overflow = useOverflow(scroller)
  const numeric = useMemo(() => numericColumns(node), [node])
  const layouts = useMemo(() => tableColumnLayouts(node), [node])

  // Streamdown 渲染单元格后，在页面绘制前将数值对齐与折行/最小宽度标记统一写入表头和正文单元格。
  useLayoutEffect(() => {
    const el = table.current
    if (!el) return
    applyTableColumnMarks(el, numeric, layouts)
  }, [numeric, layouts, children])

  const scrollable = overflow.left || overflow.right
  const data = () => (table.current ? extractTableDataFromElement(table.current) : null)
  return (
    <div data-table-frame="">
      <div
        ref={scroller}
        data-table-scroll=""
        data-fade-left={overflow.left || undefined}
        data-fade-right={overflow.right || undefined}
        tabIndex={scrollable ? 0 : undefined}
      >
        <table ref={table} data-streamdown="table" className={className}>
          {children}
        </table>
      </div>
      <div data-table-tools="">
        <BlockCopy
          label={t('block.copyMarkdown')}
          text={() => {
            const d = data()
            return d ? tableDataToMarkdown(d) : ''
          }}
        />
        <BlockAction
          label={t('block.downloadCsv')}
          onClick={() => {
            const d = data()
            if (d) downloadText(tableDataToCSV(d), 'table.csv', 'text/csv')
          }}
        >
          <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
        </BlockAction>
      </div>
    </div>
  )
}
