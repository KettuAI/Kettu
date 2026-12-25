import { toNumber, unitOf, type ReplyCard } from '@shared/reply-cards'
import { CardText, WaitRows } from './parts'

const LIMIT = /^(?:上限|总量|总共|额度|限额|容量|limit|total|max|quota|capacity|of\b)/i
const SCALE: Readonly<Record<string, number>> = {
  B: 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  KIB: 1024,
  MIB: 1024 ** 2,
  GIB: 1024 ** 3,
  TIB: 1024 ** 4,
  K: 1e3,
  M: 1e6,
  万: 1e4,
  亿: 1e8,
}
const FULL = { bad: 90, warn: 75 }

/** How many percent of `limit` are used, across units such as MB of GB. */
function percentOf(used: string, limit: string): number {
  const [a, b] = [toNumber(used), toNumber(limit)]
  if (!Number.isFinite(b) || b === 0) return /%\s*$/.test(used) ? a : Number.NaN
  const [from, to] = [unitOf(used).toUpperCase(), unitOf(limit).toUpperCase()]
  const factor =
    from !== '' && to !== '' && from !== to && SCALE[from] && SCALE[to]
      ? SCALE[from] / SCALE[to]
      : 1
  return ((a * factor) / b) * 100
}

/** How much of each limit is gone; only what is nearly full has a color of its own. */
export function Usage({ card }: { card: ReplyCard }) {
  const named = (card.head ?? []).findIndex((name, i) => i > 0 && LIMIT.test(name))
  const limitColumn = named > 0 ? named : 2
  return (
    <div className="rc-usage">
      {card.rows.map((row, i) => {
        const [used, limit] = [row[1] ?? '', row[limitColumn] ?? '']
        const percent = percentOf(used, limit)
        const level = percent >= FULL.bad ? 'bad' : percent >= FULL.warn ? 'warn' : undefined
        const sameUnit = unitOf(used) === unitOf(limit)
        const note = row
          .filter(
            (cell, c) => c > 1 && c !== limitColumn && cell !== '' && !/^[\d.]+\s*%$/.test(cell),
          )
          .join(' · ')
          // The percentage stands beside the bar already.
          .replace(/^(?:已?占用|已用|used)?\s*约?\s*[\d.]+\s*%\s*[，,。;；:：]\s*(?=\S)/i, '')
        return (
          <div key={i} className="rc-meter" data-state={level}>
            <span className="rc-name">
              <CardText>{row[0] ?? ''}</CardText>
            </span>
            <span className="rc-meter-value">
              {limit && Number.isFinite(toNumber(limit)) && (
                <>
                  <b>{sameUnit ? used.replace(/^([^\d]*[\d.,]+).*$/, '$1') : used}</b>
                  {' / '}
                  {limit}
                </>
              )}
            </span>
            <span className="rc-meter-percent">
              {Number.isFinite(percent) ? `${Math.round(percent)}%` : '—'}
            </span>
            <span className="rc-meter-track">
              <i style={{ width: `${Math.max(0, Math.min(100, percent || 0)).toFixed(1)}%` }} />
            </span>
            {note && (
              <span className="rc-detail">
                <CardText>{note}</CardText>
              </span>
            )}
          </div>
        )
      })}
      {!card.done && <WaitRows count={Math.max(0, 3 - card.rows.length)} height={36} />}
    </div>
  )
}
