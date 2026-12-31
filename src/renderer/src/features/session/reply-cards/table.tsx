import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowDown02Icon, ArrowUp02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { listOf, toNumber, type ReplyCard } from '@shared/reply-cards'
import { GlideList } from '@renderer/components/glide-list'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, Icon, More, StateCell, WaitRows } from './parts'
import { columnKinds } from './readers'

export interface RichTableCells {
  headers: readonly ReactNode[]
  rows: readonly (readonly ReactNode[])[]
}

/** The card's table: sorted by a press on a column's name, with states and bars drawn in it. */
export function DataTable({
  card,
  plain = false,
  rich,
}: {
  card: ReplyCard
  plain?: boolean
  rich?: RichTableCells
}) {
  const { t, i18n } = useTranslation('session')
  const { memory, remember, measure } = useCard()
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState({ left: false, right: false })
  const kinds = useMemo(
    () => columnKinds(card, plain || rich ? [] : listOf(card.set.bar), !rich),
    [card, plain, rich],
  )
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

  const fold = plain ? 0 : Number(card.set.fold) || 0
  const folds = fold > 0 && card.rows.length > fold
  const shown = folds && !memory.all ? rows.slice(0, fold) : rows

  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    const update = () => {
      const max = el.scrollWidth - el.clientWidth
      const left = max > 1 && el.scrollLeft > 1
      const right = max > 1 && el.scrollLeft < max - 1
      setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
    }
    update()
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null
    ro?.observe(el)
    if (el.firstElementChild) ro?.observe(el.firstElementChild)
    el.addEventListener('scroll', update, { passive: true })
    return () => {
      ro?.disconnect()
      el.removeEventListener('scroll', update)
    }
  }, [card.head?.length, shown.length])

  if (!card.head) return card.done ? null : <WaitRows count={3} height={32} />

  const press = (column: number) =>
    remember({
      sort:
        sort?.column !== column
          ? { column, descending: false }
          : sort.descending
            ? null
            : { column, descending: true },
    })
  const tops = kinds.map((kind, i) => {
    if (kind !== 'bar') return 1
    let max = 0
    for (const row of card.rows) {
      const val = Math.abs(toNumber(row[i])) || 0
      if (val > max) max = val
    }
    return max || 1
  })
  const widths = kinds.map((kind, i) => {
    if (kind !== 'bar') return 0
    let max = 0
    for (const row of card.rows) {
      const w = measure(row[i] ?? '')
      if (w > max) max = w
    }
    return Math.ceil(max) + 2
  })
  let firstMax = 0
  for (const row of card.rows) {
    const w = measure(row[0] ?? '', 13, 500)
    if (w > firstMax) firstMax = w
  }
  const compactFirst =
    card.rows.length > 0 &&
    card.rows.every((row) => {
      const text = (row[0] ?? '').trim()
      return !/\s/.test(text) && text.length <= 34
    })
  const short = compactFirst || firstMax <= 132
  const overflowX = fade.left || fade.right

  return (
    <>
      <GlideList
        rows=".rc-table-row"
        glideClassName="rc-table-glide"
        className="rc-table-wrap"
        data-overflow-x={overflowX || undefined}
      >
        <div
          ref={scrollerRef}
          className="rc-table-box"
          data-fade-left={fade.left || undefined}
          data-fade-right={fade.right || undefined}
        >
          <table className="rc-table" data-short={short || undefined}>
            <thead>
              <tr>
                {card.head.map((name, i) => (
                  <th
                    key={i}
                    data-kind={kinds[i]}
                    aria-sort={
                      sort?.column === i
                        ? sort.descending
                          ? 'descending'
                          : 'ascending'
                        : undefined
                    }
                  >
                    {rich ? (
                      <div
                        className="rc-th-rich"
                        data-disabled={!card.done || undefined}
                        onClick={(event) => {
                          if (!card.done) return
                          if (
                            (event.target as HTMLElement | null)?.closest(
                              'a, button, [role="button"]',
                            )
                          ) {
                            return
                          }
                          press(i)
                        }}
                      >
                        <span className="rc-th-label">{rich.headers[i] ?? name}</span>
                        <button
                          type="button"
                          className="rc-th-sort"
                          aria-label={name || t('cards.sortColumn', { number: i + 1 })}
                          disabled={!card.done}
                          onClick={() => press(i)}
                        >
                          <Icon
                            icon={
                              sort?.column === i && sort.descending
                                ? ArrowDown02Icon
                                : ArrowUp02Icon
                            }
                            size={12}
                          />
                        </button>
                      </div>
                    ) : (
                      <button type="button" disabled={!card.done} onClick={() => press(i)}>
                        {name}
                        <Icon
                          icon={
                            sort?.column === i && sort.descending ? ArrowDown02Icon : ArrowUp02Icon
                          }
                          size={12}
                        />
                      </button>
                    )}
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
                        {rich ? (
                          (rich.rows[i]?.[c] ?? cell)
                        ) : kinds[c] === 'state' ? (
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
          {!card.done && !rich && (
            <WaitRows count={Math.max(0, 2 - card.rows.length)} height={32} />
          )}
        </div>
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
