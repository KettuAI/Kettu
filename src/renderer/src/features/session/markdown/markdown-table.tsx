import { useContext, useMemo, useRef, useState, type ComponentProps } from 'react'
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
import { DEFAULT_SETTINGS } from '@shared/settings'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useSettingsStore } from '@renderer/stores/settings-store'
import type { ReplyTableCardProps } from '../reply-cards/reply-card'
import type { RichTableCells } from '../reply-cards/table'
import { BlockAction, BlockCopy } from './block-frame'
import { downloadText } from './download'
import { LiveContext } from './live'
import { extractTableDataFromNode, hasPicture, planTable, type HastNode } from './table-columns'
import { TableDialog } from './table-dialog'
import { decomposeTableChildren } from './table-head'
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

const spanOf = (value: unknown): number => {
  const n = Number(value)
  return Number.isFinite(n) ? n : 1
}

function tableHasSpans(node: HastNode | undefined): boolean {
  if (!node) return false
  if (
    (node.tagName === 'th' || node.tagName === 'td') &&
    (spanOf(node.properties?.colSpan) > 1 || spanOf(node.properties?.rowSpan) > 1)
  ) {
    return true
  }
  return (node.children ?? []).some(tableHasSpans)
}

const LazyReplyTableCard = lazyPart(() =>
  import('../reply-cards/reply-card').then((module) => ({
    default: module.ReplyTableCard,
  })),
)

/**
 * Draws an ordinary Markdown table of a reply in the look of the `table` card when the setting is
 * on and the table holds no pictures or spanned cells; otherwise falls back to `MarkdownTable`.
 */
export function ReplyMarkdownTable({
  sessionId,
  ...props
}: ComponentProps<'table'> & ExtraProps & { sessionId: string }) {
  const tableCards = useSettingsStore(
    (s) => s.settings.thread.tableCards ?? DEFAULT_SETTINGS.thread.tableCards,
  )
  const live = useContext(LiveContext)
  const hastNode = props.node as HastNode | undefined
  const eligible = useMemo(
    () => tableCards && !hasPicture(hastNode) && !tableHasSpans(hastNode),
    [tableCards, hastNode],
  )
  const decomposed = useMemo(
    () => (eligible ? decomposeTableChildren(props.children) : null),
    [eligible, props.children],
  )
  const data = useMemo(
    () => (eligible && decomposed ? extractTableDataFromNode(hastNode) : null),
    [eligible, decomposed, hastNode],
  )
  const rich = useMemo<RichTableCells | null>(
    () =>
      decomposed && data
        ? {
            headers: decomposed.headerCells.map((cell) => cell.props.children),
            rows: decomposed.bodyRows.map((row) =>
              Array.from(
                { length: data.headers.length },
                (_, i) => row.cells[i]?.props.children ?? '',
              ),
            ),
          }
        : null,
    [decomposed, data],
  )
  if (!data || !rich || data.headers.length === 0) return <MarkdownTable {...props} />
  const cardProps: ReplyTableCardProps = {
    head: data.headers,
    rows: data.rows,
    rich,
    done: !live,
    sessionId,
  }
  return (
    <PartBoundary fallback={<MarkdownTable {...props} />}>
      <LazyReplyTableCard {...cardProps} />
    </PartBoundary>
  )
}
