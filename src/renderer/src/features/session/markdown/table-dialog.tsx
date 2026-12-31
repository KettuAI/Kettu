import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Download01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { tableDataToCSV, tableDataToMarkdown, type TableData } from 'streamdown'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { BlockAction, BlockCopy } from './block-frame'
import { downloadText } from './download'
import { planTable, tableRowSearchIndex, tableSize, type HastNode } from './table-columns'
import { TableView } from './table-view'

const MOST_WIDTH_PX = 1600
/** What stays free of the window beside the dialog, and the dialog's own padding. */
const OUTSIDE_PX = 48
const INSIDE_PX = 48
/** Fewer rows are read faster than filtered. */
const FILTER_FROM_ROWS = 11

/**
 * A table with nothing cut, in a window as wide as it needs: at least its width in the reply, at most
 * the app's window.
 */
export function TableDialog({
  node,
  children,
  data,
  from,
  fontSizePx,
  pinned,
  onPin,
  className,
  onClose,
}: {
  node: HastNode | undefined
  children: ReactNode
  data: () => TableData | null
  /** Its width in the reply. */
  from: number
  fontSizePx: number
  pinned: number | null
  onPin: (column: number | null) => void
  className?: string
  onClose: () => void
}) {
  const { t } = useTranslation('session')
  const table = useRef<HTMLTableElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  // The window keeps its height while rows are left out.
  const [fullPx, setFullPx] = useState<number>()
  const filter = (next: string) => {
    if (query === '') setFullPx(body.current?.offsetHeight)
    setQuery(next)
  }
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', onResize, { passive: true })
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const size = useMemo(() => tableSize(node), [node])
  const room = Math.min(MOST_WIDTH_PX, windowWidth - OUTSIDE_PX) - INSIDE_PX
  const plan = useMemo(() => planTable(node, room, fontSizePx, true), [node, room, fontSizePx])
  const width = Math.min(room, Math.max(plan.naturalPx, from)) + INSIDE_PX

  const rowTexts = useMemo(() => tableRowSearchIndex(node), [node])
  const out = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return rowTexts.map((text) => !words.every((word) => text.includes(word)))
  }, [rowTexts, query])
  const shown = out.filter((isOut) => !isOut).length
  // A row left out keeps its part in the columns' widths, so nothing moves while filtering.
  useLayoutEffect(() => {
    const rows = table.current?.tBodies[0]?.rows ?? []
    for (const [index, row] of Array.from(rows).entries()) {
      row.toggleAttribute('data-out', out[index] ?? false)
    }
  }, [out, children])

  const rows = t('block.rows', { count: size.rows })
  const columns = t('block.columns', { count: size.columns })
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="viewer"
        showCloseButton
        className="table-dialog"
        style={{ width, maxWidth: 'none' }}
      >
        <DialogHeader className="table-dialog-head">
          <DialogTitle>{t('block.tableDialogTitle')}</DialogTitle>
          <DialogDescription className="tabular">
            {shown < size.rows
              ? `${t('block.tableFilteredCount', { shown, total: size.rows })} \u00b7 ${columns}`
              : t('block.tableSize', { rows, columns })}
          </DialogDescription>
          <div data-table-tools="">
            {size.rows >= FILTER_FROM_ROWS && (
              <label className="table-dialog-filter">
                <HugeiconsIcon icon={Search01Icon} strokeWidth={1.9} aria-hidden />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => filter(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && query !== '') {
                      event.stopPropagation()
                      filter('')
                    }
                  }}
                  placeholder={t('block.filterTable')}
                  aria-label={t('block.filterTable')}
                />
              </label>
            )}
            <BlockCopy
              label={t('block.copyMarkdown')}
              text={() => {
                const copied = data()
                return copied ? tableDataToMarkdown(copied) : ''
              }}
            />
            <BlockAction
              label={t('block.downloadCsv')}
              onClick={() => {
                const saved = data()
                if (saved) downloadText(tableDataToCSV(saved), 'table.csv', 'text/csv')
              }}
            >
              <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
            </BlockAction>
          </div>
        </DialogHeader>
        <div
          ref={body}
          className="markdown table-dialog-body"
          style={{ flexBasis: query === '' ? undefined : fullPx }}
        >
          <TableView
            ref={table}
            plan={plan}
            pinned={pinned}
            onPin={onPin}
            data={data}
            className={className}
          >
            {children}
          </TableView>
          {shown === 0 && <p className="table-dialog-none">{t('block.noMatchingRows')}</p>}
        </div>
      </DialogContent>
    </Dialog>
  )
}
