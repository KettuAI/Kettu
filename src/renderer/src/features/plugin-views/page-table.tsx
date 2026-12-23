import { memo, useMemo, useState, type CSSProperties, type MouseEvent } from 'react'
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PluginTableBlock, PluginTableRow, PluginTableSort } from '@shared/plugin-page'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@renderer/components/ui/empty'
import { Spinner } from '@renderer/components/ui/spinner'
import { Glyph } from '@renderer/features/shell/glyph'
import { exactCount } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { pageGlide } from '@renderer/lib/row-glide'
import { RowMenu } from './list-rows'
import { Value } from './page-values'
import { ViewGlyph } from './parts'
import { TONES } from './tones'
import { chunksOf, useChunk } from './row-chunk'
import { cellOf, drawnColumns, sortedRows, type DrawnColumn } from './table-model'
import { busyKey, type ActionHandle } from './use-plugin-view'

const glideRows = pageGlide('tr[data-runs]')
/** A row's height until its part of the table was drawn once. */
const ROW_HEIGHT = 37
/** The width of a character of a cell, for the least width of the table. */
const CHAR = 7.5
const CELL_PADDING = 24
const MENU_WIDTH = 40

const Row = memo(function Row({
  row,
  columns,
  menu,
  block,
  handle,
}: {
  row: PluginTableRow
  columns: DrawnColumn[]
  /** Some row of the table has a menu, so each has its column. */
  menu: boolean
  block?: string
  handle: ActionHandle
}) {
  const first = row.actions?.[0]
  const extra = { row: row.id, ...(block ? { block } : {}) }
  const able = first && !first.disabled && handle.busy === null
  const run = () => {
    if (able) handle.run(first, extra)
  }
  const onClick = (event: MouseEvent<HTMLElement>) => {
    // A click on the row's own button or menu is theirs, and one that ends a selection is none.
    if ((event.target as Element).closest('button, a, [role="menu"]')) return
    const selection = window.getSelection()
    if (selection?.isCollapsed === false && selection.containsNode(event.currentTarget, true))
      return
    run()
  }
  const title = String(cellOf(row, columns[0]!)?.value ?? row.id)
  return (
    <tr
      data-runs={able ? '' : undefined}
      aria-busy={(first && handle.busy === busyKey(first, extra)) || undefined}
      onClick={first ? onClick : undefined}
    >
      {columns.map((column, i) => {
        const cell = cellOf(row, column)
        const value = cell && <Value value={cell.value} style={column} />
        const text =
          cell?.tone === undefined ? value : <Badge variant={TONES[cell.tone]}>{value}</Badge>
        return (
          <td
            key={column.key}
            data-end={column.end || undefined}
            data-mono={column.mono || undefined}
            // The first cell of a row that does something is its button.
            data-selectable={i === 0 && first ? undefined : ''}
          >
            {cell && (
              <span className="kpv-cell">
                <ViewGlyph icon={cell.icon} size={15} />
                <span className="kpv-cell__text">
                  {i === 0 && first ? (
                    <button type="button" className="focus-ring" disabled={!able} onClick={run}>
                      {text}
                    </button>
                  ) : (
                    <span title={typeof cell.value === 'string' ? cell.value : undefined}>
                      {text}
                    </span>
                  )}
                  {cell.note && (
                    <small title={cell.note} data-selectable="">
                      {cell.note}
                    </small>
                  )}
                </span>
              </span>
            )}
          </td>
        )
      })}
      {menu && (
        <td className="kpv-table__menu">
          {(row.actions?.length ?? 0) > 1 && (
            <RowMenu
              title={title}
              actions={row.actions!}
              row={row.id}
              block={block}
              handle={handle}
            />
          )}
        </td>
      )}
    </tr>
  )
})

function TableChunk({
  rows,
  first,
  ...rest
}: {
  rows: PluginTableRow[]
  first: boolean
  columns: DrawnColumn[]
  menu: boolean
  block?: string
  handle: ActionHandle
}) {
  const { ref, drawn, height } = useChunk<HTMLTableSectionElement>(first)
  return (
    <tbody ref={ref}>
      {drawn ? (
        rows.map((row) => <Row key={row.id} row={row} {...rest} />)
      ) : (
        <tr aria-hidden style={{ height: height ?? rows.length * ROW_HEIGHT }}>
          <td colSpan={rest.columns.length + (rest.menu ? 1 : 0)} />
        </tr>
      )}
    </tbody>
  )
}

function Heading({
  column,
  sort,
  onSort,
}: {
  column: DrawnColumn
  sort: PluginTableSort | undefined
  onSort: (sort: PluginTableSort | undefined) => void
}) {
  const own = sort?.column === column.key ? sort : undefined
  const order = own ? (own.descending ? 'descending' : 'ascending') : undefined
  const { key, end } = column
  // The largest amounts first, words from A on, then the other way round, then as it came.
  const start = end
  const next = () => {
    if (!own) return onSort({ column: key, descending: start })
    if ((own.descending ?? false) === start) return onSort({ column: key, descending: !start })
    onSort(undefined)
  }
  return (
    <th scope="col" data-end={end || undefined} aria-sort={order}>
      {column.sortable ? (
        <button type="button" className="focus-ring" data-on={own ? '' : undefined} onClick={next}>
          <span>{column.label}</span>
          <Glyph icon={order === 'ascending' ? ArrowUp01Icon : ArrowDown01Icon} size={13} />
        </button>
      ) : (
        <span data-selectable="">{column.label}</span>
      )}
    </th>
  )
}

/** The pages of a table whose rows the script gives a page at a time. */
function Pages({
  paging,
  busy,
  onPage,
}: {
  paging: NonNullable<PluginTableBlock['paging']>
  busy: boolean
  onPage: (page: number) => void
}) {
  const { t } = useTranslation('plugin-views')
  const { page, pages, total, more } = paging
  const last = pages === undefined ? !more : page >= pages
  if (page <= 1 && last && total === undefined) return null
  return (
    <div className="kpv-pages">
      <span role="status">
        {total !== undefined && t('table.rows', { count: total, shown: exactCount(total) })}
      </span>
      {busy && <Spinner className="size-3.5" />}
      <span className="kpv-num">
        {pages === undefined
          ? t('table.page', { page: exactCount(page) })
          : t('table.pageOf', { page: exactCount(page), pages: exactCount(Math.max(1, pages)) })}
      </span>
      <Button
        variant="quiet"
        size="icon-sm"
        aria-label={t('table.previous')}
        title={t('table.previous')}
        disabled={busy || page <= 1}
        onClick={() => onPage(page - 1)}
      >
        <Glyph icon={ArrowLeft01Icon} size={15} />
      </Button>
      <Button
        variant="quiet"
        size="icon-sm"
        aria-label={t('table.next')}
        title={t('table.next')}
        disabled={busy || last}
        onClick={() => onPage(page + 1)}
      >
        <Glyph icon={ArrowRight01Icon} size={15} />
      </Button>
    </div>
  )
}

export const PageTable = memo(function PageTable({
  block,
  handle,
}: {
  block: PluginTableBlock
  handle: ActionHandle
}) {
  const { t } = useTranslation('plugin-views')
  const { id, rows, paging, title } = block
  // The user's own order over the one the rows came in: undefined until a heading is clicked.
  const [picked, setPicked] = useState<PluginTableSort | null>()
  const asked = paging && id ? handle.asks[id] : undefined
  const waiting = id !== undefined && handle.asking === id
  const sort = paging ? (asked?.sort ?? block.sort) : picked === undefined ? block.sort : picked
  const columns = useMemo(() => drawnColumns(block), [block])
  const chunks = useMemo(() => {
    const own = !paging && picked
    return chunksOf(own ? sortedRows(rows, own, currentLocale()) : rows)
  }, [rows, paging, picked])
  const menu = rows.some((row) => (row.actions?.length ?? 0) > 1)

  const onSort = (next: PluginTableSort | undefined) => {
    if (!paging || id === undefined) return setPicked(next ?? null)
    // Another order starts from its first page.
    handle.ask(
      id,
      next ? { sort: { column: next.column, descending: next.descending ?? false } } : {},
    )
  }
  const onPage = (page: number) => {
    if (id !== undefined) handle.ask(id, { ...asked, page })
  }

  const chars = columns.reduce((sum, column) => sum + column.chars, 0)
  const least = chars * CHAR + columns.length * CELL_PADDING + (menu ? MENU_WIDTH : 0)
  return (
    <section className="kpv-panel" aria-label={title} aria-busy={waiting || undefined}>
      {title && (
        <header className="kpv-panel__head">
          <h3 data-selectable="">{title}</h3>
        </header>
      )}
      {rows.length === 0 ? (
        <Empty className="kpv-panel__empty">
          <EmptyHeader>
            <EmptyTitle data-selectable="">{block.empty?.title ?? t('empty')}</EmptyTitle>
            {block.empty?.description && (
              <EmptyDescription data-selectable="">{block.empty.description}</EmptyDescription>
            )}
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="kpv-table__scroll">
          <div
            ref={glideRows}
            className="kpv-table__rows"
            style={{ '--kpv-table-least': `${Math.round(least)}px` } as CSSProperties}
          >
            <table className="kpv-table" data-waiting={waiting || undefined}>
              <colgroup>
                {columns.map((column) => (
                  <col
                    key={column.key}
                    style={{ width: `${((column.chars * CHAR + CELL_PADDING) / least) * 100}%` }}
                  />
                ))}
                {menu && <col style={{ width: MENU_WIDTH }} />}
              </colgroup>
              <thead>
                <tr>
                  {columns.map((column) => (
                    <Heading
                      key={column.key}
                      column={column}
                      sort={sort ?? undefined}
                      onSort={onSort}
                    />
                  ))}
                  {menu && (
                    <th scope="col">
                      <span className="sr-only">{t('more')}</span>
                    </th>
                  )}
                </tr>
              </thead>
              {chunks.map((chunk, i) => (
                <TableChunk
                  key={i}
                  rows={chunk}
                  first={i === 0}
                  columns={columns}
                  menu={menu}
                  block={id}
                  handle={handle}
                />
              ))}
            </table>
          </div>
        </div>
      )}
      {block.truncated && (
        <p className="kpv-note kpv-panel__note">{t('truncated', { count: rows.length })}</p>
      )}
      {paging && <Pages paging={paging} busy={waiting} onPage={onPage} />}
    </section>
  )
})
