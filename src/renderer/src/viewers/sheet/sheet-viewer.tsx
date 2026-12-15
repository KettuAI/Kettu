// The sheet type's viewer: the grid, which the window drives in the artifact viewer, drawing the
// formula bar, the sheet tabs and the tools itself; anywhere else, as in a copy, the grid with tabs
// of its own, read only. A print lays every sheet out as a table.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  CHART_HEIGHT,
  CHART_WIDTH,
  chartLegend,
  cellName,
  parseCell,
  parseRange,
  parseWorkbook,
  resolveCells,
  sameWorkbook,
  workbookText,
  type CellAt,
  type Workbook,
} from '@shared/artifact-sheet'
import type { BookSaveState, BookState } from '@shared/artifact-runtime/workbook-sheet'
import type { ViewerConfig, ViewerView } from '@shared/artifact-types'
import { Empty, EmptyDescription, EmptyHeader } from '@renderer/components/ui/empty'
import { Spinner } from '@renderer/components/ui/spinner'
import { normalizeCssColor } from '@renderer/lib/css-color'
import { cn } from '@renderer/lib/utils'
import { markReady } from '../common/boot'
import { useContent } from '../common/use-content'
import { useSource, type Loaded } from '../common/use-source'
import { SheetChartView } from './chart'
import type { Grid, GridEvents, ShownChart } from './grid'
import { COLUMN_HEADER_HEIGHT, ROW_HEADER_WIDTH } from './metrics'
import { report, useDrive, type BookAsk } from './use-drive'

/** How long edits rest before they are saved as a version. */
const SAVE_AFTER_MS = 900
/** The longest a print waits for the formula engine's results. */
const SETTLE_MS = 5_000
/** How long a page in a frame waits for the window to drive it before it shows its own tabs. */
const DRIVE_WAIT_MS = 800

function bookOf(text: string | null | undefined): Workbook | null | 'invalid' {
  if (text === null || text === undefined) return null
  const parsed = parseWorkbook(text)
  return 'book' in parsed ? parsed.book : 'invalid'
}

function useDark(): boolean {
  const read = () => document.documentElement.dataset.theme === 'dark'
  const [dark, setDark] = useState(read)
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(read()))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => observer.disconnect()
  }, [])
  return dark
}

/** A sheet asked for by a thumbnail's address, from 0; the first when none. */
function askedSheet(): number {
  const sheet = Number(new URLSearchParams(location.search).get('sheet'))
  return Number.isSafeInteger(sheet) && sheet >= 0 ? sheet : 0
}

export function SheetViewer({ config, view }: { config: ViewerConfig; view: ViewerView }) {
  const asks = useRef<(ask: BookAsk) => void>(() => {})
  const state = useDrive((ask) => asks.current(ask))
  const framed = window.parent !== window && view === 'normal'
  const [waited, setWaited] = useState(!framed)
  useEffect(() => {
    if (waited) return
    const timer = setTimeout(() => setWaited(true), DRIVE_WAIT_MS)
    return () => clearTimeout(timer)
  }, [waited])
  if (view === 'print') return <PrintBook config={config} />
  if (state && view === 'normal') return <DrivenBook config={config} state={state} asksRef={asks} />
  if (!waited) return null
  return <PlainBook config={config} view={view} />
}

function Problem({ reason }: { reason: string | null }) {
  const { t } = useTranslation('viewers')
  return (
    <Empty className="h-full">
      <EmptyHeader>
        <EmptyDescription>
          {reason ? t('load.invalid', { reason }) : t('load.failed')}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

function Loading() {
  return (
    <div className="grid h-full place-items-center">
      <Spinner className="text-muted-foreground" />
    </div>
  )
}

/** The grid in `container`, made once the page has the room for it. */
function useGrid(
  container: React.RefObject<HTMLDivElement | null>,
  events: React.RefObject<GridEvents>,
): Grid | null {
  const dark = useDark()
  const [grid, setGrid] = useState<Grid | null>(null)
  const darkAtStart = useRef(dark)
  useEffect(() => {
    const el = container.current
    if (!el) return
    let live = true
    let made: Grid | null = null
    void import('./grid')
      .then(({ Grid }) =>
        Grid.create(el, darkAtStart.current, {
          moved: () => events.current.moved(),
          edited: () => events.current.edited(),
          released: () => events.current.released(),
          hovered: (at) => events.current.hovered(at),
        }),
      )
      .then((created) => {
        if (!live) return created.dispose()
        made = created
        setGrid(created)
      })
    return () => {
      live = false
      made?.dispose()
    }
  }, [container, events])
  useEffect(() => grid?.setDark(dark), [grid, dark])
  return grid
}

/** The charts of the sheet shown, laid over the grid where they sit and moved as it scrolls. */
function ChartLayer({
  grid,
  container,
  editable,
  onDrawn,
}: {
  grid: Grid | null
  container: React.RefObject<HTMLDivElement | null>
  editable: boolean
  /** How many charts it drew, each time that changes. */
  onDrawn?: (count: number) => void
}) {
  const { t } = useTranslation('viewers')
  const [charts, setCharts] = useState<{
    list: ShownChart[]
    left: number
    top: number
    frozen: ReturnType<Grid['frozen']>
  }>({ list: [], left: 0, top: 0, frozen: null })
  useEffect(() => {
    if (!grid) return
    let frame = 0
    const read = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const box = container.current?.getBoundingClientRect()
        setCharts({
          list: grid.shownCharts(),
          left: box?.left ?? 0,
          top: box?.top ?? 0,
          frozen: grid.frozen(),
        })
      })
    }
    read()
    const stop = grid.watch(read)
    window.addEventListener('resize', read)
    return () => {
      stop()
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', read)
    }
  }, [grid, container])
  const drawn = charts.list.length
  useEffect(() => onDrawn?.(drawn), [onDrawn, drawn])
  if (charts.list.length === 0) return null
  // The grid scrolls on its own canvas, so a wheel over a chart is handed to it.
  const onWheel = (event: React.WheelEvent) => {
    const canvas = document
      .elementsFromPoint(event.clientX, event.clientY)
      .find((el) => el instanceof HTMLCanvasElement)
    canvas?.dispatchEvent(new WheelEvent('wheel', event.nativeEvent))
  }
  return (
    <div className="sheet-charts" style={{ top: COLUMN_HEADER_HEIGHT, left: ROW_HEADER_WIDTH }}>
      {charts.list.map(({ index, chart, box, data }) => {
        // A chart that scrolls with the cells goes under the frozen rows and columns.
        const frozen = charts.frozen
        const at = parseCell(chart.at)
        const top = frozen && at && at.row >= frozen.rows ? Math.max(0, frozen.bottom - box.y) : 0
        const left =
          frozen && at && at.col >= frozen.columns ? Math.max(0, frozen.right - box.x) : 0
        return (
          <figure
            key={`${index}:${chart.at}:${chart.type}`}
            className="sheet-chart"
            style={{
              transform: `translate(${box.x - charts.left - ROW_HEADER_WIDTH}px, ${box.y - charts.top - COLUMN_HEADER_HEIGHT}px)`,
              width: box.width,
              height: box.height,
              ...((top > 0 || left > 0) && { clipPath: `inset(${top}px 0 0 ${left}px)` }),
            }}
            onWheel={onWheel}
          >
            {data && (
              <SheetChartView
                type={chart.type}
                title={chart.title}
                legend={chartLegend(chart, data.series.length)}
                data={data}
                width={box.width}
                height={box.height}
              />
            )}
            {editable && (
              <button
                type="button"
                className="sheet-chart__remove"
                aria-label={t('sheet.removeChart')}
                title={t('sheet.removeChart')}
                onClick={() => grid?.removeChart(index)}
              >
                <HugeiconsIcon icon={Cancel01Icon} size={14} strokeWidth={1.9} />
              </button>
            )}
          </figure>
        )
      })}
    </div>
  )
}

/** The tint of a changed cell: the theme's own blue, faint, resolved since the grid draws on a canvas. */
function changedTint(): string {
  return (
    normalizeCssColor('color-mix(in srgb, var(--control-on) 12%, transparent)', {
      root: document.body,
    }) ?? 'transparent'
  )
}

function DrivenBook({
  config,
  state,
  asksRef,
}: {
  config: ViewerConfig
  state: BookState
  asksRef: React.RefObject<(ask: BookAsk) => void>
}) {
  const source = useSource(config, state.version)
  const parsed = useMemo(() => bookOf(source.loaded?.text), [source.loaded?.text])
  const container = useRef<HTMLDivElement>(null)
  const events = useRef<GridEvents>({
    moved: () => {},
    edited: () => {},
    released: () => {},
    hovered: () => {},
  })
  const grid = useGrid(container, events)
  const stateRef = useRef(state)
  useLayoutEffect(() => {
    stateRef.current = state
  })

  // The version the grid shows, and the text it was loaded from or last saved as.
  const shown = useRef<Loaded | null>(null)
  const run = useRef<{
    timer: number
    busy: boolean
    again: boolean
    before: Loaded | null
    state: BookSaveState | null
    version: number | null
  }>({ timer: 0, busy: false, again: false, before: null, state: null, version: null })
  // An edit made while a save ran is saved once it is done.
  const saveAgain = useRef(() => {})

  const sendLayout = useRef(0)
  const layout = useCallback(() => {
    if (!grid || !shown.current) return
    cancelAnimationFrame(sendLayout.current)
    sendLayout.current = requestAnimationFrame(() => {
      const el = container.current
      if (!el || !shown.current) return
      const now = stateRef.current
      report({
        t: 'layout',
        version: shown.current.version,
        sheets: grid.sheetNames(),
        sheet: grid.sheetIndex(),
        selection: grid.selection(),
        places: now.track.map(({ key, range }) => ({ key, box: grid.boxOf(range, el) })),
      })
    })
  }, [grid])

  const saved = useCallback((next: BookSaveState, version: number | null, undo: boolean) => {
    run.current.state = next
    report({ t: 'save', state: next, version, undo })
  }, [])

  const save = useCallback(async () => {
    const r = run.current
    clearTimeout(r.timer)
    if (!grid || !shown.current) return
    if (r.busy) {
      r.again = true
      return
    }
    const book = grid.snapshot()
    if (!book) return
    const text = workbookText(book)
    const then = bookOf(shown.current.text)
    if (text === shown.current.text || (then && then !== 'invalid' && sameWorkbook(then, book))) {
      if (r.state === 'editing') saved(r.version ? 'saved' : 'editing', r.version, !!r.before)
      return
    }
    r.busy = true
    r.before ??= shown.current
    saved('saving', null, false)
    const base = shown.current.version
    const result = await source.write(base, text)
    r.busy = false
    if (result.ok) {
      shown.current = { version: result.version, text }
      r.version = result.version
      saved('saved', result.version, true)
      if (r.again) {
        r.again = false
        saveAgain.current()
      }
    } else {
      saved(
        result.code === 'conflict' ? 'conflict' : result.code === 'invalid' ? 'refused' : 'failed',
        null,
        false,
      )
    }
  }, [grid, source, saved])
  useEffect(() => {
    saveAgain.current = () => void save()
  }, [save])

  // A changed cell the pointer rests on, told to the window with its text before and now.
  const hovered = useRef<string | null>(null)
  const hover = useCallback(
    (at: CellAt | null) => {
      const el = container.current
      const now = stateRef.current
      const name = at ? cellName(at) : null
      const changed =
        name !== null &&
        now.before != null &&
        now.marks.some((range) => {
          const r = parseRange(range)
          return !!r && at!.row >= r.r1 && at!.row <= r.r2 && at!.col >= r.c1 && at!.col <= r.c2
        })
      if (!grid || !el || !at || !changed || !name) {
        if (hovered.current !== null) report({ t: 'hover', cell: null })
        hovered.current = null
        return
      }
      if (hovered.current === name) return
      hovered.current = name
      const box = grid.boxOf(name, el)
      const sheetName = grid.sheetNames()[grid.sheetIndex()] ?? ''
      void source.textOf(now.before!).then((text) => {
        if (hovered.current !== name || !box) return
        const before = bookOf(text)
        report({
          t: 'hover',
          cell: name,
          box,
          label: grid.labelOf(at),
          before: before && before !== 'invalid' ? grid.shownIn(before, sheetName, at) : '',
          after: grid.displayText(name),
        })
      })
    },
    [grid, source],
  )

  useEffect(() => {
    events.current = {
      hovered: hover,
      moved: () => {
        hover(null)
        layout()
      },
      edited: () => {
        if (stateRef.current.mode !== 'edit') return
        const r = run.current
        if (r.state !== 'editing') saved('editing', null, false)
        clearTimeout(r.timer)
        r.timer = window.setTimeout(() => void save(), SAVE_AFTER_MS)
        layout()
      },
      released: () => {
        if (!grid || stateRef.current.mode !== 'comment') return
        const picked = grid.selection()
        const el = container.current
        if (!picked || !el) return
        const box = grid.boxOf(picked.range, el)
        if (!box) return
        report({
          t: 'pick',
          sheet: grid.sheetIndex(),
          range: picked.range,
          text: grid.displayText(picked.range),
          box,
        })
      },
    }
  }, [grid, layout, save, saved, hover])

  // A version to show: the first, one the window asks for, or one an agent wrote while this page
  // was open. A version this page wrote itself is already shown.
  useEffect(() => {
    if (!grid || !source.loaded || parsed === null || parsed === 'invalid') return
    const loaded = source.loaded
    if (shown.current && shown.current.version === loaded.version) return
    if (shown.current && shown.current.text === loaded.text) {
      shown.current = loaded
      return
    }
    const keep = shown.current ? { selection: grid.selection()?.range ?? null } : null
    shown.current = loaded
    grid.load(parsed, stateRef.current.sheet, keep)
    grid.setEditable(stateRef.current.mode === 'edit' && loaded.version === source.head)
    layout()
  }, [grid, source.loaded, source.head, parsed, layout])

  // The window's state: the sheet, the mode, the cells to find, tint and land on.
  useEffect(() => {
    if (!grid || !shown.current) return
    grid.showSheet(state.sheet)
    grid.setEditable(state.mode === 'edit' && shown.current.version === source.head)
    grid.mark(state.marks, changedTint())
    layout()
  }, [grid, state.sheet, state.mode, state.marks, state.track, source.head, layout])
  const selectSeq = useRef(0)
  useEffect(() => {
    if (!grid || !shown.current || !state.select || selectSeq.current === state.select.seq) return
    selectSeq.current = state.select.seq
    grid.select(state.select.range)
    layout()
  }, [grid, state.select, source.loaded, layout])

  useEffect(() => {
    asksRef.current = (ask) => {
      if (!grid) return
      switch (ask.do) {
        case 'retry':
          void save()
          return
        case 'undo': {
          const before = run.current.before
          if (!before || !shown.current) return
          void source.write(shown.current.version, before.text).then((result) => {
            if (!result.ok) return saved('failed', null, false)
            const book = bookOf(before.text)
            run.current.before = null
            run.current.version = result.version
            shown.current = { version: result.version, text: before.text }
            if (book && book !== 'invalid') grid.load(book, stateRef.current.sheet, null)
            saved('saved', result.version, false)
            layout()
          })
          return
        }
        case 'add-sheet':
          if (stateRef.current.mode !== 'edit') return
          grid.addSheet()
          layout()
          return
        case 'input':
          if (stateRef.current.mode !== 'edit') return
          grid.input(ask.text)
          layout()
          return
        case 'format':
          // Filtering only changes what is shown, so it works while viewing too.
          if (stateRef.current.mode !== 'edit' && ask.format !== 'filter') return
          grid.format(ask.format, ask.color)
          layout()
      }
    }
  })

  useEffect(() => {
    const onResize = () => layout()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [layout])
  useEffect(
    () => () => {
      clearTimeout(run.current.timer)
      cancelAnimationFrame(sendLayout.current)
    },
    [],
  )

  return (
    <div className="relative h-full">
      <div ref={container} className="sheet-grid absolute inset-0" />
      <ChartLayer
        grid={grid}
        container={container}
        editable={state.mode === 'edit' && source.loaded?.version === source.head}
      />
      {source.failed && <Problem reason={null} />}
      {parsed === 'invalid' && <Problem reason={null} />}
      {!grid && !source.failed && <Loading />}
    </div>
  )
}

/** The grid read only, with tabs of its own: a copy, or a card's thumbnail without them. */
function PlainBook({ config, view }: { config: ViewerConfig; view: ViewerView }) {
  const content = useContent(config)
  const parsed = useMemo(() => bookOf(content.text), [content.text])
  const container = useRef<HTMLDivElement>(null)
  const events = useRef<GridEvents>({
    moved: () => {},
    edited: () => {},
    released: () => {},
    hovered: () => {},
  })
  const grid = useGrid(container, events)
  const [sheet, setSheet] = useState(view === 'thumbnail' ? askedSheet() : 0)
  const [settled, setSettled] = useState(false)
  const [drawn, setDrawn] = useState(0)
  useEffect(() => {
    if (!grid || parsed === null || parsed === 'invalid') return
    grid.load(parsed, sheet, null)
    grid.setEditable(false)
    if (view !== 'thumbnail') return
    // A thumbnail is taken once the formula engine settled and the grid drew it.
    const timer = setTimeout(() => setSettled(true), 300)
    return () => clearTimeout(timer)
  }, [grid, parsed, sheet, view])
  // ...and its charts, which lie over the grid, are drawn too.
  const charts = parsed && parsed !== 'invalid' ? (parsed.sheets[sheet]?.charts?.length ?? 0) : 0
  useEffect(() => {
    if (!settled || drawn < charts) return
    requestAnimationFrame(() => requestAnimationFrame(() => void markReady()))
  }, [settled, drawn, charts])
  if (content.failed || parsed === 'invalid') return <Problem reason={null} />
  const book = parsed
  return (
    <div className="flex h-full flex-col">
      <div className="relative min-h-0 flex-1">
        <div
          ref={container}
          className={cn('sheet-grid absolute inset-0', view === 'thumbnail' && 'sheet-grid--still')}
        />
        <ChartLayer grid={grid} container={container} editable={false} onDrawn={setDrawn} />
        {(!grid || !book) && <Loading />}
      </div>
      {view === 'normal' && book && book.sheets.length > 1 && (
        <div role="tablist" className="sheet-tabs">
          {book.sheets.map((s, i) => (
            <button
              key={s.name}
              type="button"
              role="tab"
              aria-selected={i === sheet}
              data-on={i === sheet || undefined}
              className="sheet-tab"
              onClick={() => setSheet(i)}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Every sheet as a table with its shown values, one after another, for a PDF. */
function PrintBook({ config }: { config: ViewerConfig }) {
  const content = useContent(config)
  const parsed = useMemo(() => bookOf(content.text), [content.text])
  const container = useRef<HTMLDivElement>(null)
  const events = useRef<GridEvents>({
    moved: () => {},
    edited: () => {},
    released: () => {},
    hovered: () => {},
  })
  const grid = useGrid(container, events)
  const [sheets, setSheets] = useState<ReturnType<Grid['shownSheets']> | null>(null)
  useEffect(() => {
    if (!grid || parsed === null || parsed === 'invalid') return
    grid.load(parsed, 0, null)
    let live = true
    // The formula engine's results are applied before the shown values are read, and left on the
    // root for an export, which writes them beside the formulas.
    void grid.settled(parsed, SETTLE_MS).then(() => {
      if (!live) return
      document.documentElement.dataset.results = JSON.stringify(grid.formulaResults(parsed))
      setSheets(grid.shownSheets(parsed))
    })
    return () => {
      live = false
    }
  }, [grid, parsed])
  useLayoutEffect(() => {
    if (sheets) void markReady()
  }, [sheets])
  if (content.failed || parsed === 'invalid') return <Problem reason={null} />
  return (
    <>
      <div ref={container} className="sheet-grid sheet-grid--hidden" aria-hidden />
      {sheets && parsed && (
        <div className="sheet-print">
          {sheets.map((sheet, index) => {
            const styles = new Map(
              resolveCells(parsed, parsed.sheets[index]!).map((cell) => [
                `${cell.row},${cell.col}`,
                cell.style,
              ]),
            )
            return (
              <section key={sheet.name} className="sheet-print__sheet">
                <h2>{sheet.name}</h2>
                <table>
                  <tbody>
                    {sheet.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((text, c) => {
                          const style = styles.get(`${r},${c}`) ?? {}
                          const numeric =
                            text !== '' && !Number.isNaN(Number(text.replace(/[$,%\s]/g, '')))
                          return (
                            <td
                              key={c}
                              style={{
                                fontWeight: style.bold ? 600 : undefined,
                                fontStyle: style.italic ? 'italic' : undefined,
                                color: style.color,
                                background: style.fill,
                                textAlign: style.align ?? (numeric ? 'right' : 'left'),
                              }}
                            >
                              {text}
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {sheet.charts.map(({ chart, data }, i) => {
                  const width = chart.width ?? CHART_WIDTH
                  const height = chart.height ?? CHART_HEIGHT
                  return (
                    <figure
                      key={i}
                      className="sheet-chart sheet-print__chart"
                      style={{ width, height }}
                    >
                      <SheetChartView
                        type={chart.type}
                        title={chart.title}
                        legend={chartLegend(chart, data.series.length)}
                        data={data}
                        width={width}
                        height={height}
                      />
                    </figure>
                  )
                })}
              </section>
            )
          })}
        </div>
      )}
    </>
  )
}
