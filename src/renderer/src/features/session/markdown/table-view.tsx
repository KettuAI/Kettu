import {
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from 'react'
import type { TableData } from 'streamdown'
import { Tooltip, TooltipContent } from '@renderer/components/ui/tooltip'
import { InTable } from './live'
import { markTableColumns, type TablePlan } from './table-columns'
import { withPins } from './table-head'
import { TablePinsContext, useTableSlide } from './table-slide'

/** A cell that ends in an ellipsis, with all of its text. */
interface CutCell {
  cell: HTMLTableCellElement
  text: string
}

/** The table itself as its plan lays it out, in the frame it slides in. */
export function TableView({
  plan,
  pinned,
  onPin,
  data,
  className,
  children,
  ref,
}: {
  plan: TablePlan
  pinned: number | null
  onPin: (column: number | null) => void
  data: () => TableData | null
  className?: string
  children: ReactNode
  ref?: Ref<HTMLTableElement>
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const table = useRef<HTMLTableElement>(null)
  useImperativeHandle(ref, () => table.current!, [])
  const [cut, setCut] = useState<CutCell | null>(null)

  const layout = `${plan.fit}:${plan.wrapPx}:${plan.columns.length}`
  const slide = useTableSlide(scroller, table, pinned, layout)
  useLayoutEffect(() => {
    if (table.current) markTableColumns(table.current, plan.columns, slide.pinned)
  }, [plan.columns, slide.pinned, children])

  const pins = useMemo(() => ({ slide, pin: onPin }), [slide, onPin])
  const drawn = useMemo(() => withPins(children), [children])

  const onPointerOver = (event: PointerEvent) => {
    const target = event.target as Element
    const cell = target.closest<HTMLTableCellElement>('td')
    const isCut =
      cell !== null && cell.scrollWidth > cell.clientWidth && !target.closest('[data-long-id]')
    if (!isCut) return setCut(null)
    const row = (cell.parentElement as HTMLTableRowElement).sectionRowIndex
    const text = data()?.rows[row]?.[cell.cellIndex] ?? cell.textContent
    setCut((prev) => (prev?.cell === cell ? prev : { cell, text }))
  }

  return (
    <InTable value>
      <TablePinsContext value={pins}>
        <div ref={scroller} data-table-scroll="" tabIndex={slide.slides ? 0 : undefined}>
          <table
            ref={table}
            data-streamdown="table"
            data-fit={plan.fit}
            className={className}
            style={{ '--table-wrap': `${plan.wrapPx}px` } as CSSProperties}
            onPointerOver={onPointerOver}
            onPointerLeave={() => setCut(null)}
          >
            {plan.columns.some((column) => column.picturePx !== null) && (
              <colgroup>
                {plan.columns.map((column, index) => (
                  <col key={index} style={{ width: column.picturePx ?? undefined }} />
                ))}
              </colgroup>
            )}
            {drawn}
          </table>
        </div>
        <Tooltip open={cut !== null}>
          <TooltipContent anchor={cut?.cell} className="max-w-md">
            <span className="wrap-anywhere">{cut?.text}</span>
          </TooltipContent>
        </Tooltip>
      </TablePinsContext>
    </InTable>
  )
}
