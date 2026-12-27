import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { ArrowLeftRightIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { LESS_IS_BETTER, listOf, toNumber, unitOf, type ReplyCard } from '@shared/reply-cards'
import { LocalMedia } from '../media/local-media'
import { useMediaFile } from '../media/use-media-file'
import { CardText, Icon, Pill, WaitRows } from './parts'

const YES = /^(?:✓|✔|✅|是|有|支持|可以|能|はい|yes|true|supported)$/i
const NO = /^(?:×|✗|✘|❌|否|无|不支持|没有|不行|不能|いいえ|no|none|false|—|–|-|n\/a)$/i
const NO_MARK = /^[×✗✘❌—–-]$/

/** The one smallest value of a row of sizes, times or counts, where less is better. */
function winner(row: readonly string[]): number {
  const cells = row.slice(1)
  const units = new Set(cells.map(unitOf))
  const values = cells.map(toNumber)
  if (cells.length < 2 || units.size !== 1 || !values.every(Number.isFinite)) return -1
  if (!LESS_IS_BETTER.test([...units][0]!)) return -1
  const least = Math.min(...values)
  return values.filter((value) => value === least).length === 1 ? values.indexOf(least) : -1
}

/** Options side by side with the suggested one framed, or a picture before and after. */
export function Compare({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const images = listOf(card.set.images)
  if (images.length >= 2) return <BeforeAfter before={images[0]!} after={images[1]!} />
  if (!card.head) return <WaitRows count={4} height={40} />
  const options = card.head.slice(1)
  const best = options.indexOf(card.set.best ?? '')
  return (
    <>
      <div className="rc-compare-box">
        <div
          className="rc-compare"
          role="table"
          style={{ '--rc-options': options.length } as CSSProperties}
        >
          {best >= 0 && (
            <i
              aria-hidden
              className="rc-best"
              style={{ gridColumn: best + 2, gridRow: `1 / span ${card.rows.length + 1}` }}
            />
          )}
          <div role="row">
            <span role="columnheader" data-head="" style={{ gridRow: 1 }} />
            {options.map((name, i) => (
              <span
                role="columnheader"
                key={i}
                data-head=""
                style={{ gridRow: 1, gridColumn: i + 2 }}
              >
                <span className="rc-compare-text">
                  <CardText>{name}</CardText>
                </span>
                {i === best && <Pill>{t('cards.suggested')}</Pill>}
              </span>
            ))}
          </div>
          {card.rows.map((row, r) => {
            const wins = winner(row)
            return (
              <div role="row" key={r} data-last={r === card.rows.length - 1 || undefined}>
                <span role="rowheader" style={{ gridRow: r + 2 }}>
                  <span className="rc-compare-text">{row[0]}</span>
                </span>
                {options.map((_, i) => (
                  <span role="cell" key={i} style={{ gridRow: r + 2, gridColumn: i + 2 }}>
                    <CompareCell text={row[i + 1] ?? ''} wins={wins === i} />
                  </span>
                ))}
              </div>
            )
          })}
        </div>
      </div>
      {!card.done && <WaitRows count={Math.max(0, 3 - card.rows.length)} height={40} />}
    </>
  )
}

function CompareCell({ text, wins }: { text: string; wins: boolean }) {
  if (YES.test(text)) {
    return (
      <span className="rc-state-icon" data-state="ok" role="img" aria-label={text}>
        <Icon icon={Tick02Icon} />
      </span>
    )
  }
  if (NO.test(text)) return <span className="rc-no">{NO_MARK.test(text) ? '—' : text}</span>
  return wins ? (
    <b className="rc-compare-text">
      <CardText>{text}</CardText>
    </b>
  ) : (
    <span className="rc-compare-text">
      <CardText>{text}</CardText>
    </span>
  )
}

/** Two pictures in one frame, with a line to drag between them. */
function BeforeAfter({ before, after }: { before: string; after: string }) {
  const { t } = useTranslation('session')
  const frame = useRef<HTMLDivElement>(null)
  const old = useMediaFile(before, 'image', frame)
  const now = useMediaFile(after, 'image', frame)
  const [at, setAt] = useState(50)
  if (
    old.shown.kind !== 'granted' ||
    now.shown.kind !== 'granted' ||
    old.shown.grant.kind !== 'image' ||
    now.shown.grant.kind !== 'image'
  ) {
    if (old.enabled && (old.shown.kind === 'asking' || now.shown.kind === 'asking')) {
      return <div ref={frame} className="rc-swipe" data-wait="" />
    }
    return (
      <div ref={frame} className="rc-swipe-apart">
        <LocalMedia path={before} origin="image" alt={t('cards.before')} />
        <LocalMedia path={after} origin="image" alt={t('cards.after')} />
      </div>
    )
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    setAt(Math.max(0, Math.min(100, ((event.clientX - box.left) / box.width) * 100)))
  }
  const key = (event: KeyboardEvent) => {
    const by = { ArrowLeft: -5, ArrowRight: 5 }[event.key]
    if (by === undefined) return
    event.preventDefault()
    setAt((value) => Math.max(0, Math.min(100, value + by)))
  }
  const { width = 16, height = 9 } = now.shown.grant
  return (
    <div
      ref={frame}
      className="rc-swipe"
      style={{ '--rc-at': `${at}%`, aspectRatio: `${width} / ${height}` } as CSSProperties}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        move(event)
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event)
      }}
    >
      <img src={now.shown.grant.url} alt={t('cards.after')} draggable={false} />
      <img src={old.shown.grant.url} alt={t('cards.before')} draggable={false} data-old="" />
      <span data-side="old">{t('cards.before')}</span>
      <span data-side="new">{t('cards.after')}</span>
      <div
        className="rc-swipe-line"
        role="slider"
        tabIndex={0}
        aria-label={t('cards.swipe')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(at)}
        onKeyDown={key}
      >
        <span>
          <Icon icon={ArrowLeftRightIcon} size={14} />
        </span>
      </div>
    </div>
  )
}
