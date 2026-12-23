import { BoundedMap } from '@renderer/lib/bounded-map'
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
} from 'react'
import { File01Icon, MinusSignIcon, PlusSignIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { CHART_HEIGHT, CHART_WIDTH, chartLegend } from '@shared/artifact-sheet'
import { OFFICE_PREVIEW_LIMIT } from '@shared/media'
import {
  SHEET_DEFAULT_COL,
  SHEET_DEFAULT_ROW,
  SHEET_ZOOM_DEFAULT,
  anchoredSheetScroll,
  atMaxSheetZoom,
  atMinSheetZoom,
  clampSheetZoom,
  isDefaultSheetZoom,
  matchSheetZoomShortcut,
  resetSheetZoom,
  sheetZoomPercent,
  stepSheetZoom,
  wheelSheetZoom,
} from '@shared/sheet-zoom'
import { Kbd } from '@renderer/components/ui/kbd'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { isEditable } from '@renderer/features/artifacts/keys'
import { readMedia } from '@renderer/lib/media-bytes'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { PaneEmpty, PaneIcon } from '@renderer/features/shell/panel-button'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { SheetChartView } from '@renderer/viewers/sheet/chart'
import type { DocumentFailure } from './document-failure'
import { Lines } from './file-preview'
import type { SheetData, SheetMessage, SheetRequest } from './sheet-data'
import {
  columnName,
  type Axis,
  firstCellFrom,
  indexAt,
  makeAxis,
  mergesIn,
  rowCells,
  cellText,
  scaleSheetSize,
  sheetZoomMetrics,
  sizeOf,
  startOf,
  textAt,
} from './sheet-layout'
import SheetWorker from './sheet-worker?worker'
import './sheet-viewer.css'

/** A short sheet still fills the pane as a sheet does. */
const MIN_ROWS = 60
const MIN_COLS = 16
/** Rows and columns drawn beyond the view, so a scroll shows no blank edge before it catches up. */
const OVERSCAN = 4
/** What is drawn changes only a chunk at a time, as every change to the page costs a restyle. */
const ROW_CHUNK = 24
const COL_CHUNK = 4

/** Where each sheet was left, at 100% scale, so another tab and back finds the place it was at. */
const positions = new BoundedMap<string, { top: number; left: number }>(100)
/** Each workbook's zoom factor, so another tab and back keeps the chosen density. */
const zooms = new BoundedMap<string, number>(100)

/**
 * A workbook's visible sheets, one tab each, drawn as a grid of the cells' shown text. The file
 * is parsed in a worker; the grid draws only the rows and columns in view, so a sheet of a
 * hundred thousand rows scrolls like a short one. A file opened again is a new stage.
 */
export default function SheetStage({
  viewKey,
  url,
  name,
  onFailed,
}: {
  /** What each sheet's place is kept under. */
  viewKey: string
  url: string
  name: string
  onFailed: (failure: DocumentFailure) => void
}) {
  const { t } = useTranslation('files')
  const [sheets, setSheets] = useState<SheetData[]>([])
  const [done, setDone] = useState(false)
  const [active, setActive] = useState(0)
  const [zoomState, setZoomState] = useState(() => ({
    key: viewKey,
    value: zooms.get(viewKey) ?? SHEET_ZOOM_DEFAULT,
  }))
  const zoom =
    zoomState.key === viewKey ? zoomState.value : (zooms.get(viewKey) ?? SHEET_ZOOM_DEFAULT)
  const zoomRef = useRef(zoom)
  useLayoutEffect(() => {
    zoomRef.current = zoom
  }, [zoom])
  // The page's handler outlives a render, so it follows the latest one.
  const failed = useRef(onFailed)
  useEffect(() => {
    failed.current = onFailed
  })

  useEffect(() => {
    const reading = new AbortController()
    const worker = new SheetWorker()
    worker.onmessage = ({ data }: MessageEvent<SheetMessage>) => {
      if (data.kind === 'sheet') setSheets((held) => [...held, data.sheet])
      else if (data.kind === 'done') setDone(true)
      else failed.current(data.reason)
    }
    // The worker stopped without an answer, as it does when the workbook outgrows its memory.
    worker.onerror = () => failed.current('invalid')
    readMedia(url, reading.signal).then(
      (bytes) => {
        if (bytes.length > OFFICE_PREVIEW_LIMIT) return failed.current('unreadable')
        worker.postMessage({ bytes } satisfies SheetRequest, [bytes.buffer])
      },
      () => {
        if (!reading.signal.aborted) failed.current('unreadable')
      },
    )
    return () => {
      reading.abort()
      worker.terminate()
    }
  }, [url])

  const updateZoom = useCallback(
    (compute: (current: number) => number): boolean => {
      const current = zoomRef.current
      const next = clampSheetZoom(compute(current))
      if (next === current) return false
      zoomRef.current = next
      zooms.set(viewKey, next)
      setZoomState({ key: viewKey, value: next })
      return true
    },
    [viewKey],
  )

  const handleStep = useCallback(
    (direction: 1 | -1) => {
      updateZoom((current) => stepSheetZoom(current, direction))
    },
    [updateZoom],
  )

  const handleReset = useCallback(() => {
    updateZoom(() => resetSheetZoom())
  }, [updateZoom])

  const handleWheelZoom = useCallback(
    (deltaY: number, deltaMode: number): boolean =>
      updateZoom((current) => wheelSheetZoom(current, deltaY, deltaMode)),
    [updateZoom],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || isEditable(event.target)) return
      const action = matchSheetZoomShortcut(event, isMod(event))
      if (action === null) return
      event.preventDefault()
      event.stopPropagation()
      if (action === 0) handleReset()
      else handleStep(action)
    },
    [handleReset, handleStep],
  )

  if (done && sheets.length === 0) {
    return (
      <PaneEmpty
        className="absolute inset-0"
        icon={<PaneIcon icon={File01Icon} size={20} />}
        title={t('preview.sheetsHiddenTitle')}
        text={t('preview.sheetsHiddenDescription')}
      />
    )
  }
  const sheet = sheets[active]
  if (!sheet) return <Lines />
  const percent = sheetZoomPercent(zoom)
  const atMin = atMinSheetZoom(zoom)
  const atMax = atMaxSheetZoom(zoom)
  const atDefault = isDefaultSheetZoom(zoom)
  return (
    <div
      className="kp-sheet absolute inset-0 flex flex-col"
      data-selectable=""
      data-sheet-zoom=""
      onKeyDown={handleKeyDown}
    >
      <Tabs
        value={String(active)}
        onValueChange={(next) => setActive(Number(next))}
        className="min-h-0 flex-1 gap-0"
      >
        <div className="kp-sheet__header">
          <TabsList
            variant="line"
            aria-label={t('preview.sheets', { name })}
            className="kp-sheet__tabs h-8 justify-start overflow-x-auto px-2 pb-1.5"
          >
            {sheets.map((each, index) => (
              <TabsTrigger key={each.name} value={String(index)} className="flex-none">
                {each.name}
              </TabsTrigger>
            ))}
          </TabsList>
          <div
            role="group"
            aria-label={t('preview.sheetZoom')}
            className="kp-sheet__zoom app-region-no-drag"
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="kp-sheet__zoom-btn"
                    aria-label={t('preview.sheetZoomOut')}
                    aria-disabled={atMin || undefined}
                    onClick={() => {
                      if (!atMin) handleStep(-1)
                    }}
                  />
                }
              >
                <PaneIcon icon={MinusSignIcon} size={12} />
              </TooltipTrigger>
              <TooltipContent>
                {t('preview.sheetZoomOut')}
                <Kbd>{formatShortcut('Mod+-')}</Kbd>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="kp-sheet__zoom-value"
                    aria-label={t('preview.sheetZoomLevel', { percent })}
                    aria-disabled={atDefault || undefined}
                    data-zoomed={!atDefault || undefined}
                    onClick={() => {
                      if (!atDefault) handleReset()
                    }}
                  />
                }
              >
                {percent}%
              </TooltipTrigger>
              <TooltipContent>
                {t('preview.sheetZoomReset')}
                <Kbd>{formatShortcut('Mod+0')}</Kbd>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="kp-sheet__zoom-btn"
                    aria-label={t('preview.sheetZoomIn')}
                    aria-disabled={atMax || undefined}
                    onClick={() => {
                      if (!atMax) handleStep(1)
                    }}
                  />
                }
              >
                <PaneIcon icon={PlusSignIcon} size={12} />
              </TooltipTrigger>
              <TooltipContent>
                {t('preview.sheetZoomIn')}
                <Kbd>{formatShortcut('Mod+=')}</Kbd>
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
        <TabsContent value={String(active)} className="relative min-h-0 flex-1">
          <SheetGrid
            key={sheet.name}
            sheet={sheet}
            placeKey={`${viewKey}\0${sheet.name}`}
            zoom={zoom}
            onWheelZoom={handleWheelZoom}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}

/** The rows and columns drawn, which are the ones in view and a margin around them. */
interface Drawn {
  r0: number
  r1: number
  c0: number
  c1: number
}

function SheetGrid({
  sheet,
  placeKey,
  zoom,
  onWheelZoom,
}: {
  sheet: SheetData
  placeKey: string
  zoom: number
  onWheelZoom: (deltaY: number, deltaMode: number) => boolean
}) {
  const { t } = useTranslation('files')
  const box = useRef<HTMLDivElement>(null)
  const [drawn, setDrawn] = useState<Drawn | null>(null)
  const pendingAnchor = useRef<{ x: number; y: number } | null>(null)
  const prevLayout = useRef<{
    placeKey: string
    headWidth: number
    headHeight: number
    rowsTotal: number
    colsTotal: number
    zoom: number
  } | null>(null)
  const latestWheel = useRef(onWheelZoom)
  useEffect(() => {
    latestWheel.current = onWheelZoom
  })

  const layout = useMemo(() => {
    const rows = Math.max(sheet.rows, MIN_ROWS)
    const cols = Math.max(sheet.cols, MIN_COLS)
    const metrics = sheetZoomMetrics(zoom, rows)
    return {
      rows: makeAxis(rows, sheet.rowHeights, SHEET_DEFAULT_ROW, metrics.zoom),
      cols: makeAxis(cols, sheet.colWidths, SHEET_DEFAULT_COL, metrics.zoom),
      metrics,
    }
  }, [sheet, zoom])

  const layoutZoomRef = useRef(layout.metrics.zoom)
  useLayoutEffect(() => {
    layoutZoomRef.current = layout.metrics.zoom
  }, [layout.metrics.zoom])

  const measure = useCallback(() => {
    const el = box.current
    if (!el) return
    const { rows, cols } = layout
    const first = (axis: Axis, offset: number, chunk: number) =>
      Math.floor(Math.max(0, indexAt(axis, offset) - OVERSCAN) / chunk) * chunk
    const last = (axis: Axis, offset: number, chunk: number) =>
      Math.min(
        axis.count - 1,
        Math.ceil((indexAt(axis, offset) + OVERSCAN + 1) / chunk) * chunk - 1,
      )
    const next: Drawn = {
      r0: first(rows, el.scrollTop, ROW_CHUNK),
      r1: last(rows, el.scrollTop + el.clientHeight, ROW_CHUNK),
      c0: first(cols, el.scrollLeft, COL_CHUNK),
      c1: last(cols, el.scrollLeft + el.clientWidth, COL_CHUNK),
    }
    setDrawn((held) =>
      held &&
      held.r0 === next.r0 &&
      held.r1 === next.r1 &&
      held.c0 === next.c0 &&
      held.c1 === next.c1
        ? held
        : next,
    )
  }, [layout])

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const { rows, cols, metrics } = layout
    const prev = prevLayout.current
    if (!prev || prev.placeKey !== placeKey) {
      const saved = positions.get(placeKey)
      if (saved) {
        el.scrollTop = saved.top * metrics.zoom
        el.scrollLeft = saved.left * metrics.zoom
      }
    } else if (prev.zoom !== metrics.zoom) {
      const anchor = pendingAnchor.current
      pendingAnchor.current = null
      const nextScroll = anchoredSheetScroll({
        scrollLeft: el.scrollLeft,
        scrollTop: el.scrollTop,
        prevHeadWidth: prev.headWidth,
        prevHeadHeight: prev.headHeight,
        nextHeadWidth: metrics.headWidth,
        nextHeadHeight: metrics.headHeight,
        prevColsTotal: prev.colsTotal,
        nextColsTotal: cols.total,
        prevRowsTotal: prev.rowsTotal,
        nextRowsTotal: rows.total,
        anchor,
      })
      el.scrollLeft = nextScroll.left
      el.scrollTop = nextScroll.top
      positions.set(placeKey, {
        top: el.scrollTop / metrics.zoom,
        left: el.scrollLeft / metrics.zoom,
      })
    }
    prevLayout.current = {
      placeKey,
      headWidth: metrics.headWidth,
      headHeight: metrics.headHeight,
      rowsTotal: rows.total,
      colsTotal: cols.total,
      zoom: metrics.zoom,
    }
    measure()
  }, [placeKey, layout, measure])

  useEffect(() => {
    const el = box.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const rect = el.getBoundingClientRect()
      pendingAnchor.current = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      }
      if (!latestWheel.current(event.deltaY, event.deltaMode)) {
        pendingAnchor.current = null
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    const el = box.current
    if (!el) return
    const resizeDefer = createShellResizeDeferrer(el, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [measure])

  const { rows, cols, metrics } = layout
  const { headWidth, headHeight } = metrics
  const columnHeads: ReactNode[] = []
  const rowHeads: ReactNode[] = []
  const cells: ReactNode[] = []
  if (drawn) {
    const { r0, r1, c0, c1 } = drawn
    const merges = mergesIn(sheet, r0, r1, c0, c1)
    for (let c = c0; c <= c1; c++) {
      if (sizeOf(cols, c) === 0) continue
      columnHeads.push(
        <div
          key={c}
          className="kp-sheet__head"
          style={{
            left: headWidth + startOf(cols, c),
            width: sizeOf(cols, c),
            height: headHeight,
          }}
        >
          {columnName(c)}
        </div>,
      )
    }
    for (let r = r0; r <= r1; r++) {
      const height = sizeOf(rows, r)
      if (height === 0) continue
      const top = headHeight + startOf(rows, r)
      rowHeads.push(
        <div
          key={r}
          className="kp-sheet__head kp-sheet__head--row"
          style={{ top, width: headWidth, height }}
        >
          {r + 1}
        </div>,
      )
      const from = r < sheet.rows ? firstCellFrom(sheet, r, c0) : 0
      const end = r < sheet.rows ? sheet.rowStart[r + 1]! : 0
      for (const { col: c, cell: held } of rowCells(cols, sheet.cellCol, from, end, c0, c1)) {
        if (merges.some((m) => r >= m[0] && r <= m[2] && c >= m[1] && c <= m[3])) continue
        cells.push(
          <div
            key={`${r}:${c}`}
            className="kp-sheet__cell"
            data-kind={held < 0 ? undefined : sheet.cellKind[held]}
            style={{ left: headWidth + startOf(cols, c), top, width: sizeOf(cols, c), height }}
          >
            {held < 0 ? null : cellText(sheet, held)}
          </div>,
        )
      }
    }
    for (const [r, c, r2, c2] of merges) {
      const width = startOf(cols, c2 + 1) - startOf(cols, c)
      const height = startOf(rows, r2 + 1) - startOf(rows, r)
      if (width === 0 || height === 0) continue
      const text = textAt(sheet, r, c)
      const index = r < sheet.rows ? firstCellFrom(sheet, r, c) : 0
      cells.push(
        <div
          key={`m${r}:${c}`}
          className="kp-sheet__cell"
          data-kind={text === null ? undefined : sheet.cellKind[index]}
          style={{
            left: headWidth + startOf(cols, c),
            top: headHeight + startOf(rows, r),
            width,
            height,
          }}
        >
          {text}
        </div>,
      )
    }
  }

  const scrollVars = {
    '--sheet-zoom': String(metrics.zoom),
    '--sheet-cell-pad-x': `${metrics.cellPaddingX}px`,
    '--sheet-cell-line-height': `${metrics.cellLineHeight}px`,
  } as CSSProperties

  return (
    <div
      ref={box}
      tabIndex={0}
      role="group"
      aria-label={sheet.name}
      className="kp-sheet__scroll"
      style={scrollVars}
      onScroll={(event) => {
        const { scrollTop, scrollLeft } = event.currentTarget
        const currentZoom = layoutZoomRef.current
        positions.set(placeKey, { top: scrollTop / currentZoom, left: scrollLeft / currentZoom })
        measure()
      }}
    >
      <div
        className="kp-sheet__sizer"
        style={{ width: headWidth + cols.total, height: headHeight + rows.total }}
      >
        <div className="kp-sheet__cells">
          {cells}
          {sheet.charts.map((shown, i) => {
            const { chart, row, col } = shown
            const width = scaleSheetSize(chart.width ?? CHART_WIDTH, metrics.zoom)
            const height = scaleSheetSize(chart.height ?? CHART_HEIGHT, metrics.zoom)
            return (
              <figure
                key={i}
                className="sheet-chart"
                style={{
                  left: headWidth + startOf(cols, col),
                  top: headHeight + startOf(rows, row),
                  width,
                  height,
                }}
              >
                {shown.data ? (
                  <SheetChartView
                    type={shown.chart.type}
                    title={chart.title}
                    legend={chartLegend(shown.chart, shown.data.series.length)}
                    data={shown.data}
                    width={width}
                    height={height}
                  />
                ) : (
                  <figcaption className="kp-sheet__unread">
                    {chart.title && <strong>{chart.title}</strong>}
                    {t('preview.sheetChartUnread')}
                  </figcaption>
                )}
              </figure>
            )
          })}
        </div>
        <div className="kp-sheet__bar kp-sheet__bar--top">{columnHeads}</div>
        <div className="kp-sheet__bar kp-sheet__bar--left" style={{ width: headWidth }}>
          {rowHeads}
        </div>
        <div className="kp-sheet__corner" style={{ width: headWidth, height: headHeight }} />
      </div>
    </div>
  )
}
