import { useMemo, type CSSProperties } from 'react'
import { ArrowDown02Icon, ArrowUp02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { listOf, toNumber, type ReplyCard } from '@shared/reply-cards'
import { GlideList } from '@renderer/components/glide-list'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, Icon, More, StateCell, WaitRows } from './parts'
import { columnKinds } from './readers'

/** The card's table: sorted by a press on a column's name, with states and bars drawn in it. */
export function DataTable({ card, plain = false }: { card: ReplyCard; plain?: boolean }) {
  const { t, i18n } = useTranslation('session')
  const { memory, remember, measure } = useCard()
  const kinds = useMemo(() => columnKinds(card, plain ? [] : listOf(card.set.bar)), [card, plain])
  const { sort = null } = memory
  const rows = useMemo(() => {
    const numbered = card.rows.map((row, i) => ({ row, i }))
    if (!sort) return numbered
    const { column, descending } = sort
    const byNumber = kinds[column] === 'number' || kinds[column] === 'bar'
    return numbered.sort((a, b) => {
      const [x, y] = [a.row[column] ?? '', b.row[column] ?? '']
      const order = byNumber
        ? (toNumber(x) || 0) - (toNumber(y) || 0)
        : x.localeCompare(y, i18n.language, { numeric: true })
      return descending ? -order : order
    })
  }, [card.rows, sort, kinds, i18n.language])
  if (!card.head) return card.done ? null : <WaitRows count={3} height={40} />

  const press = (column: number) =>
    remember({
      sort:
        sort?.column !== column
          ? { column, descending: false }
          : sort.descending
            ? null
            : { column, descending: true },
    })
  const fold = plain ? 0 : Number(card.set.fold) || 0
  const folds = fold > 0 && card.rows.length > fold
  const shown = folds && !memory.all ? rows.slice(0, fold) : rows
  const tops = kinds.map((kind, i) =>
    kind === 'bar' ? Math.max(...card.rows.map((row) => Math.abs(toNumber(row[i])) || 0)) || 1 : 1,
  )
  const widths = kinds.map((kind, i) =>
    kind === 'bar' ? Math.ceil(Math.max(...card.rows.map((row) => measure(row[i] ?? '')))) + 2 : 0,
  )
  const short = Math.max(...card.rows.map((row) => measure(row[0] ?? '', 13, 500)), 0) <= 132

  return (
    <>
      <GlideList rows=".rc-table-row" glideClassName="rc-table-glide" className="rc-table-box">
        <table className="rc-table" data-short={short || undefined}>
          <thead>
            <tr>
              {card.head.map((name, i) => (
                <th
                  key={i}
                  data-kind={kinds[i]}
                  aria-sort={
                    sort?.column === i ? (sort.descending ? 'descending' : 'ascending') : undefined
                  }
                >
                  <button type="button" disabled={!card.done} onClick={() => press(i)}>
                    {name}
                    <Icon
                      icon={sort?.column === i && sort.descending ? ArrowDown02Icon : ArrowUp02Icon}
                      size={12}
                    />
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ row, i }) => (
              <tr key={i} className="rc-table-row">
                {card.head!.map((_, c) => {
                  const cell = row[c] ?? ''
                  return (
                    <td key={c} data-kind={kinds[c]}>
                      {kinds[c] === 'state' ? (
                        <StateCell text={cell} />
                      ) : kinds[c] === 'bar' ? (
                        <span
                          className="rc-cell-bar"
                          style={{ '--rc-value': px(widths[c]!) } as CSSProperties}
                        >
                          <span>{cell}</span>
                          <i>
                            <u
                              style={{
                                width: `${((Math.abs(toNumber(cell)) || 0) / tops[c]!) * 100}%`,
                              }}
                            />
                          </i>
                        </span>
                      ) : (
                        <CardText>{cell}</CardText>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {!card.done && <WaitRows count={Math.max(0, 2 - card.rows.length)} height={40} />}
      </GlideList>
      {folds && card.done && (
        <More
          open={memory.all === true}
          more={t('cards.moreRows', { count: card.rows.length - fold })}
          onToggle={() => remember({ all: !memory.all })}
        />
      )}
    </>
  )
}
