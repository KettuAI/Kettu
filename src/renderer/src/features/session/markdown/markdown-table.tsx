import { useMemo, useRef, useState, type ComponentProps } from 'react'
import { ArrowExpand01Icon, Download01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
  type ExtraProps,
  type TableData,
} from 'streamdown'
import { BlockAction, BlockCopy } from './block-frame'
import { downloadText } from './download'
import { extractTableDataFromNode, planTable, type HastNode } from './table-columns'
import { TableDialog } from './table-dialog'
import { useTableRoom } from './table-room'
import { TableView } from './table-view'

/**
 * A plain table in the reply's own type. One that does not fit shortens its longest column, slides,
 * or wraps, as its plan says; a column of one that slides can be pinned, here and enlarged alike.
 */
export function MarkdownTable({ node, children, className }: ComponentProps<'table'> & ExtraProps) {
  const { t } = useTranslation('session')
  const frame = useRef<HTMLDivElement>(null)
  const table = useRef<HTMLTableElement>(null)
  const [enlarged, setEnlarged] = useState(false)
  const [pinned, setPinned] = useState<number | null>(null)

  const hast = node as HastNode | undefined
  const { width, fontSizePx } = useTableRoom(frame)
  const plan = useMemo(() => planTable(hast, width, fontSizePx), [hast, width, fontSizePx])
  const parsed = useMemo(() => extractTableDataFromNode(hast), [hast])
  const data = (): TableData | null =>
    parsed ?? (table.current ? extractTableDataFromElement(table.current) : null)

  return (
    <div ref={frame} data-table-frame="">
      <TableView
        ref={table}
        plan={plan}
        pinned={pinned}
        onPin={setPinned}
        data={data}
        className={className}
      >
        {children}
      </TableView>
      <div data-table-tools="">
        <BlockAction label={t('block.expandTable')} onClick={() => setEnlarged(true)}>
          <HugeiconsIcon icon={ArrowExpand01Icon} strokeWidth={1.9} aria-hidden />
        </BlockAction>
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
      {enlarged && (
        <TableDialog
          node={hast}
          data={data}
          from={width}
          fontSizePx={fontSizePx}
          pinned={pinned}
          onPin={setPinned}
          className={className}
          onClose={() => setEnlarged(false)}
        >
          {children}
        </TableDialog>
      )}
    </div>
  )
}
