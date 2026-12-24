import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  codeRows,
  lineStarts,
  UNWRAPPED_COLUMNS,
  type CodeMatch,
  type CodeRows,
} from '@shared/long-code'
import { computeVirtualWindow, nextVirtualViewport } from '@shared/virtual-rows'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { FindHighlights } from '@renderer/lib/find-highlights'
import { exactCount } from '@renderer/lib/format'
import { isMac } from '@renderer/lib/platform'
import { LongCodeFind } from './long-code-find'
import './long-code.css'

/** The view's height before it is measured, its `max-height` in long-code.css. */
const VIEW_HEIGHT = 400
const PROBE = '0'.repeat(50)
const NO_PINS: readonly number[] = []

const marks = new FindHighlights('code-find-match', 'code-find-current')

interface Metrics {
  /** How many characters fit in a row. */
  columns: number
  charWidth: number
  rowHeight: number
}

const rowOfNode = (node: Node | null): HTMLElement | null =>
  (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-row]') ?? null

/** The place in the text of a point of the selection, or null when it is in no row. */
function placeOf(rows: CodeRows, node: Node, offset: number): number | null {
  // Between two rows, the point is where the row after it starts.
  const child = node.childNodes[offset]
  const el = rowOfNode(node) ?? rowOfNode(child ?? node.lastChild)
  if (!el) return null
  const { from, to } = rows.row(Number(el.dataset.row))
  if (!el.contains(node)) return child ? from : to
  if (node.nodeType === Node.TEXT_NODE) return Math.min(to, from + offset)
  return offset === 0 ? from : to
}

/**
 * A long text in a code block: a box that scrolls and holds only the rows in view, so 100,000
 * lines open and scroll as a few do. Rows are laid out by counting columns, so each is one line
 * high (see `codeRows`). A selection copies from the text itself, also past the rows drawn, and
 * Mod+F finds in all of it.
 */
export function LongCode({
  id,
  code,
  label,
  wrap,
  startLine = 1,
}: {
  /** What a `find-in-code` event names it by. */
  id: string
  code: string
  /** What a screen reader calls it. */
  label: string
  wrap: boolean
  startLine?: number
}) {
  const { t } = useTranslation('session')
  const box = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const probe = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState<Metrics | null>(null)
  const [view, setView] = useState({ top: 0, height: VIEW_HEIGHT })
  // Rows that hold an end of the selection stay drawn, since the browser drops it with them.
  const [pins, setPins] = useState(NO_PINS)
  // The lines whose part left out was asked for.
  const [whole, setWhole] = useState<ReadonlySet<number>>(() => new Set())
  const [seenCode, setSeenCode] = useState(code)
  const [found, setFound] = useState<{ matches: readonly CodeMatch[]; active: number } | null>(null)
  // A place to bring into view, until it is.
  const [target, setTarget] = useState<{ match: CodeMatch } | null>(null)
  if (code !== seenCode) {
    setSeenCode(code)
    setWhole(new Set())
    setPins(NO_PINS)
    setTarget(null)
  }

  const starts = useMemo(() => lineStarts(code), [code])
  const columns = wrap ? metrics?.columns : UNWRAPPED_COLUMNS
  const rowHeight = metrics?.rowHeight ?? 0
  const rows = useMemo(
    () => (columns === undefined ? null : codeRows(code, starts, columns, whole)),
    [code, starts, columns, whole],
  )
  // A match in a part left out shows its line whole.
  const cutTarget = target && rows ? rows.cutAt(target.match.from) : null
  if (cutTarget !== null) setWhole(new Set(whole).add(cutTarget))
  const widest = useMemo(() => {
    if (wrap) return 0
    let most = 0
    for (let i = 1; i <= starts.length; i++) {
      most = Math.max(most, (starts[i] ?? code.length) - starts[i - 1]!)
    }
    return Math.min(most, UNWRAPPED_COLUMNS)
  }, [wrap, starts, code])

  const rowHeightNow = useRef(0)
  const syncView = useCallback((el: HTMLElement) => {
    const { scrollTop, clientHeight } = el
    if (rowHeightNow.current > 0) {
      setView((prev) => nextVirtualViewport(prev, scrollTop, clientHeight, rowHeightNow.current))
    }
  }, [])

  useLayoutEffect(() => {
    const el = box.current
    const line = probe.current
    if (!el || !line) return
    const measure = (): void => {
      const text = line.firstElementChild!.getBoundingClientRect()
      if (text.width === 0) return
      const style = getComputedStyle(line)
      const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      const charWidth = text.width / PROBE.length
      const next: Metrics = {
        columns: Math.max(8, Math.floor(room / charWidth)),
        charWidth,
        rowHeight: line.getBoundingClientRect().height,
      }
      rowHeightNow.current = next.rowHeight
      setMetrics((prev) =>
        prev &&
        prev.columns === next.columns &&
        prev.charWidth === next.charWidth &&
        prev.rowHeight === next.rowHeight
          ? prev
          : next,
      )
      syncView(el)
    }
    measure()
    const deferred = createShellResizeDeferrer(el, measure)
    const observer = new ResizeObserver(() => {
      if (!deferred.defer()) measure()
    })
    observer.observe(el)
    // The code font may load, or the text size change, without the box changing.
    observer.observe(line.firstElementChild!)
    return () => {
      deferred.dispose()
      observer.disconnect()
    }
  }, [syncView])

  // Rows laid out anew keep the text at the top of the view where it was.
  const drawn = useRef<{ rows: CodeRows; rowHeight: number; code: string } | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    const before = drawn.current
    if (!el || !rows) return
    drawn.current = { rows, rowHeight, code }
    if (!before || before.code !== code || el.scrollTop === 0) return
    if (before.rows === rows && before.rowHeight === rowHeight) return
    const row = Math.min(before.rows.count - 1, Math.floor(el.scrollTop / before.rowHeight))
    const rest = el.scrollTop / before.rowHeight - row
    el.scrollTop = (rows.rowOf(before.rows.row(row).from) + rest) * rowHeight
  }, [rows, rowHeight, code])

  // After the layout effect above, so a match goes into view in the rows as they are now.
  const shownTarget = useRef<object | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el || !rows || !target || shownTarget.current === target) return
    const { from } = target.match
    shownTarget.current = target
    const top = rows.rowOf(from) * rowHeight
    if (top < el.scrollTop || top + 2 * rowHeight > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, top - el.clientHeight / 3)
    }
    if (!wrap && metrics) {
      const left = (from - rows.row(rows.rowOf(from)).from) * metrics.charWidth
      if (left < el.scrollLeft || left > el.scrollLeft + el.clientWidth * 0.7) {
        el.scrollLeft = Math.max(0, left - el.clientWidth / 3)
      }
    }
  }, [target, rows, rowHeight, wrap, metrics])

  const count = rows?.count ?? 0
  const { first, last } = computeVirtualWindow(view, count, rowHeight)
  const indices = useMemo(() => {
    const out = Array.from({ length: last - first }, (_, i) => first + i)
    const outside = pins.filter((row) => (row < first || row >= last) && row < count)
    return outside.length === 0 ? out : [...new Set([...outside, ...out])].sort((a, b) => a - b)
  }, [first, last, pins, count])

  useEffect(() => {
    const onSelection = (): void => {
      const el = inner.current
      const selection = document.getSelection()
      const next =
        !el || !selection || selection.isCollapsed
          ? NO_PINS
          : [selection.anchorNode, selection.focusNode].flatMap((node) => {
              const row = el.contains(node) ? rowOfNode(node) : null
              return row ? [Number(row.dataset.row)] : []
            })
      setPins((prev) =>
        prev.length === next.length && prev.every((row, i) => row === next[i]) ? prev : next,
      )
    }
    document.addEventListener('selectionchange', onSelection)
    return () => document.removeEventListener('selectionchange', onSelection)
  }, [])

  // A native listener, so it runs before those of the page around it.
  useEffect(() => {
    const el = box.current
    if (!el || !rows) return
    const onCopy = (event: ClipboardEvent): void => {
      const selection = document.getSelection()
      if (!selection || selection.isCollapsed || !event.clipboardData) return
      const range = selection.getRangeAt(0)
      if (!el.contains(range.commonAncestorContainer)) return
      const from = placeOf(rows, range.startContainer, range.startOffset)
      const to = placeOf(rows, range.endContainer, range.endOffset)
      if (from === null || to === null || from >= to) return
      event.preventDefault()
      event.stopPropagation()
      event.clipboardData.setData('text/plain', code.slice(from, to))
    }
    el.addEventListener('copy', onCopy)
    return () => el.removeEventListener('copy', onCopy)
  }, [rows, code])

  const owner = useRef({})
  useLayoutEffect(() => {
    const el = inner.current
    const by = owner.current
    if (!el || !rows || !found || found.matches.length === 0) {
      marks.clear(by)
      return
    }
    paint(by, el, rows, indices, found.matches, found.active)
  }, [rows, indices, found])
  useEffect(() => {
    const by = owner.current
    return () => marks.clear(by)
  }, [])

  const selectAll = (): void => {
    const el = inner.current
    if (!el || count === 0) return
    flushSync(() => setPins([0, count - 1]))
    const row = (index: number) => el.querySelector(`[data-row="${index}"]`)
    const start = row(0)
    const end = row(count - 1)
    if (start && end) {
      document.getSelection()?.setBaseAndExtent(start, 0, end, end.childNodes.length)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey
    if (!mod || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'a') return
    event.preventDefault()
    event.stopPropagation()
    selectAll()
  }

  const topOffset = useCallback((): number => {
    const top = box.current?.scrollTop ?? 0
    if (!rows || rowHeight === 0 || rows.count === 0) return 0
    return rows.row(Math.min(rows.count - 1, Math.floor(top / rowHeight))).from
  }, [rows, rowHeight])

  const onFound = useCallback(
    (matches: readonly CodeMatch[] | null, active: number, reveal: boolean) => {
      setFound(matches && { matches, active })
      const match = matches?.[active]
      if (reveal && match) setTarget({ match })
    },
    [],
  )

  return (
    <div
      className="long-code"
      data-long-code={id}
      data-wrap={wrap || undefined}
      style={{ '--code-digits': String(startLine + starts.length - 1).length } as CSSProperties}
    >
      <LongCodeFind id={id} code={code} view={box} from={topOffset} onFound={onFound} />
      <div
        ref={box}
        role="group"
        aria-label={label}
        // Scrolls by the keyboard, as any page does.
        tabIndex={0}
        data-selectable=""
        className="long-code__view"
        onKeyDown={onKeyDown}
        onScroll={(event) => syncView(event.currentTarget)}
      >
        <div ref={probe} aria-hidden className="long-code__row long-code__probe">
          <span>{PROBE}</span>
        </div>
        <Rows
          inner={inner}
          height={count * rowHeight}
          width={wrap || !metrics ? undefined : `calc(${widest * metrics.charWidth}px + 6em)`}
        >
          {rows &&
            indices.map((index) => {
              const row = rows.row(index)
              return (
                <div
                  key={index}
                  role="listitem"
                  aria-posinset={index + 1}
                  aria-setsize={count}
                  data-row={index}
                  data-line={row.first ? startLine + row.line : undefined}
                  className="long-code__row"
                  style={{ transform: `translateY(${index * rowHeight}px)` }}
                >
                  {row.cut === 0 ? (
                    code.slice(row.from, row.to)
                  ) : (
                    <button
                      type="button"
                      className="long-code__cut"
                      onClick={() => setWhole((lines) => new Set(lines).add(row.line))}
                    >
                      {t('block.lineCut', { count: row.cut, chars: exactCount(row.cut) })}
                    </button>
                  )}
                </div>
              )
            })}
        </Rows>
      </div>
    </div>
  )
}

function Rows({
  inner,
  height,
  width,
  children,
}: {
  inner: RefObject<HTMLDivElement | null>
  height: number
  width: string | undefined
  children: ReactNode
}) {
  return (
    <div ref={inner} role="list" className="long-code__rows" style={{ height, minWidth: width }}>
      {children}
    </div>
  )
}

/** Marks the matches in the rows that are drawn. */
function paint(
  by: object,
  el: HTMLElement,
  rows: CodeRows,
  indices: readonly number[],
  matches: readonly CodeMatch[],
  active: number,
): void {
  const others: Range[] = []
  const current: Range[] = []
  const drawn = el.children
  indices.forEach((index, at) => {
    const { from, to } = rows.row(index)
    const text = drawn[at]?.firstChild
    if (!(text instanceof Text)) return
    // The first match that ends in this row or after it.
    let low = 0
    let high = matches.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (matches[mid]!.to <= from) low = mid + 1
      else high = mid
    }
    for (let i = low; i < matches.length && matches[i]!.from < to; i++) {
      const range = new Range()
      range.setStart(text, Math.max(0, matches[i]!.from - from))
      range.setEnd(text, Math.min(to, matches[i]!.to) - from)
      ;(i === active ? current : others).push(range)
    }
  })
  marks.set(by, others, current)
}
