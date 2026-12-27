import type { CSSProperties, ReactNode } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ReplyCard } from '@shared/reply-cards'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, Icon, WaitRows } from './parts'

const RANGE = /(\d{1,2}:\d{2})\s*(?:[-–—~～]|到|至|to)\s*(\d{1,2}:\d{2})/

/** Minutes since midnight of the first clock time in `text`, or NaN. */
function minutesOf(text: string | undefined): number {
  const match = /(\d{1,2}):(\d{2})/.exec(text ?? '')
  return match ? Number(match[1]) * 60 + Number(match[2]) : Number.NaN
}

const clockOf = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`

function useSpan(): (minutes: number) => string {
  const { t } = useTranslation('session')
  return (minutes) => {
    const [hours, rest] = [Math.floor(minutes / 60), Math.round(minutes % 60)]
    return hours === 0
      ? t('cards.time.minutes', { count: rest })
      : rest === 0
        ? t('cards.time.hours', { count: hours })
        : t('cards.time.both', { hours, minutes: rest })
  }
}

type Tone = 'bad' | 'ok' | 'warn' | null
interface Moment {
  time: string
  what: string
  detail: string
  tone: Tone
}

function toneOf(cell: string): Tone {
  if (/^(?:坏|故障|异常|严重|出错|失败|中断|障害|bad|down|error|fail|outage|broken)/i.test(cell)) {
    return 'bad'
  }
  // "Done" is no recovery: only what says that it works again is one.
  if (
    /^(?:好了|已?恢复|已?修好|已?修复|已?解决|復旧|ok\b|fixed|resolved|recovered|restored)/i.test(
      cell,
    )
  ) {
    return 'ok'
  }
  if (/^(?:注意|变慢|警告|warn|degraded|slow)/i.test(cell)) return 'warn'
  return null
}
const PLAIN_STATE = /^(?:正常|普通|已?完成|done|normal|ok|—|–|-)?$/i
const RECOVERS = /恢复|復旧|recovered|restored|back to normal|resolved/i

function readMoments(card: ReplyCard): Moment[] {
  const moments = card.rows.map(([time = '', what = '', detail = '', state]): Moment => {
    const said = (state ?? detail).trim()
    const tone = toneOf(said)
    const says = tone !== null || PLAIN_STATE.test(said) ? '' : said
    return {
      time,
      what,
      detail: state === undefined ? says : [detail, says].filter(Boolean).join(' · '),
      tone,
    }
  })
  const bad = moments.find(({ tone }) => tone === 'bad')
  if (bad && !moments.some(({ tone }) => tone === 'ok')) {
    const over = moments.findLast(
      (moment) => moment.tone !== 'bad' && RECOVERS.test(moment.what + moment.detail),
    )
    if (over) over.tone = 'ok'
  }
  return moments
}

const isAgenda = (card: ReplyCard): boolean =>
  card.rows.length > 0 &&
  card.rows.filter((row) => RANGE.test(row[0] ?? '')).length * 2 >= card.rows.length

/** What stands beside the title: how long it was down or took, or how full the day is. */
export function TimelineTotal({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const span = useSpan()
  if (isAgenda(card)) {
    const slots = readSlots(card).filter(({ free }) => !free)
    const busy = slots.reduce((sum, { from, to }) => sum + Math.max(0, to - from), 0)
    return t('cards.time.agenda', { count: slots.length, span: span(busy) })
  }
  const moments = readMoments(card)
  const bad = moments.findIndex(({ tone }) => tone === 'bad')
  const over = moments.findLast(({ tone }, i) => tone === 'ok' && i > bad)
  const lost = bad >= 0 && over ? minutesOf(over.time) - minutesOf(moments[bad]!.time) : 0
  if (lost > 0) return t('cards.time.down', { span: span(lost) })
  const clocks = moments.every(({ time }) => /^\d{1,2}:\d{2}$/.test(time.trim()))
  const took = minutesOf(moments.at(-1)?.time) - minutesOf(moments[0]?.time)
  return clocks && took > 0 ? t('cards.time.total', { span: span(took) }) : null
}

/** What happened when, or, for rows from one time to another, a day with its gaps and clashes. */
export function Timeline({ card }: { card: ReplyCard }) {
  const { width, measure } = useCard()
  if (isAgenda(card)) return <Agenda card={card} />
  const moments = readMoments(card)
  const timeCap = Math.max(60, Math.min(140, Math.floor(width * 0.34)))
  const times = Math.min(
    timeCap,
    Math.ceil(Math.max(34, ...moments.map(({ time }) => measure(time, 12.5)))) + 2,
  )
  // From what broke to what mended it the line is red.
  const hurt = moments.map((_, i) => {
    const last = moments.slice(0, i + 1).findLast(({ tone }) => tone === 'bad' || tone === 'ok')
    return last?.tone === 'bad'
  })
  return (
    <ol className="rc-timeline" style={{ '--rc-name': px(times) } as CSSProperties}>
      {moments.map((moment, i) => {
        return (
          <li key={i} data-tone={moment.tone ?? undefined} data-hurt={hurt[i] || undefined}>
            <time>{moment.time}</time>
            <i aria-hidden />
            <div>
              <span className="rc-name">
                <CardText>{moment.what}</CardText>
              </span>
              {moment.detail && (
                <p>
                  <CardText>{moment.detail}</CardText>
                </p>
              )}
            </div>
          </li>
        )
      })}
      {!card.done &&
        Array.from({ length: Math.max(0, 3 - moments.length) }, (_, i) => (
          <li key={`wait-${i}`}>
            <time />
            <i aria-hidden />
            <WaitRows count={1} height={22} />
          </li>
        ))}
    </ol>
  )
}

interface Slot {
  from: number
  to: number
  what: string
  detail: string
  state: string
  free: boolean
}

const FREE =
  /^(?:空档?|空闲|空着|休息|午休|缓冲|空き|休憩|free|break|buffer|gap|lunch break)(?:时间|time)?$/i
const FREE_STATE = /^(?:空档|空闲|空着|free)/i
const SETTLED = /^(?:固定|计划|已定|已确认|—|–|-|fixed|planned|confirmed|scheduled)$/i
const CLASHES = /冲突|撞|conflict|clash|overlap/i

function readSlots(card: ReplyCard): Slot[] {
  return card.rows.flatMap(([time = '', what = '', detail = '', state = '']) => {
    const range = RANGE.exec(time)
    const from = minutesOf(range?.[1] ?? time)
    if (Number.isNaN(from)) return []
    return [
      {
        from,
        to: Math.max(from, minutesOf(range?.[2] ?? time)),
        what,
        detail,
        state: state.trim(),
        free: FREE.test(what.trim()) || FREE_STATE.test(state.trim()),
      },
    ]
  })
}

function Agenda({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const span = useSpan()
  const slots = readSlots(card)
  const now = minutesOf(card.set.now)
  const lines: ReactNode[] = []
  let end = Number.NaN
  let nowShown = Number.isNaN(now)
  const drawNow = () => {
    nowShown = true
    lines.push(
      <li key="now" className="rc-now">
        <time>{clockOf(now)}</time>
        <i aria-hidden />
      </li>,
    )
  }
  slots.forEach((slot, i) => {
    if (slot.free) {
      if (!nowShown && now < slot.from) drawNow()
      if (now < slot.to) nowShown = true
      lines.push(
        <li key={i} className="rc-free" data-said="">
          <time>{clockOf(slot.from)}</time>
          <span>
            {t('cards.time.free', { span: span(slot.to - slot.from) })}
            {slot.detail && (
              <>
                {' · '}
                <CardText>{slot.detail}</CardText>
              </>
            )}
          </span>
        </li>,
      )
      end = Number.isNaN(end) ? slot.to : Math.max(end, slot.to)
      return
    }
    const gap = slot.from - end
    if (!nowShown && now < slot.from) drawNow()
    if (gap >= 30) {
      const left = now > end && now < slot.from ? slot.from - now : gap
      lines.push(
        <li key={`free-${i}`} className="rc-free">
          <time />
          <span>{t('cards.time.free', { span: span(left) })}</span>
        </li>,
      )
    }
    const on = now >= slot.from && now < slot.to
    if (on) nowShown = true
    const clash = slot.from < end || CLASHES.test(slot.state)
    // A longer slot is taller, within reason.
    const height = Math.round(Math.min(92, 40 + Math.max(0, slot.to - slot.from - 30) * 0.32))
    lines.push(
      <li key={i} data-when={on ? 'now' : now >= slot.to ? 'past' : undefined}>
        <time>
          {clockOf(slot.from)}
          {slot.to > slot.from && <small>{clockOf(slot.to)}</small>}
        </time>
        <div
          className="rc-slot"
          style={{ minHeight: px(slot.detail ? Math.max(48, height) : height) }}
        >
          <span className="rc-name">
            <CardText>{slot.what}</CardText>
          </span>
          {slot.detail && (
            <p>
              <CardText>{slot.detail}</CardText>
            </p>
          )}
          {on ? (
            <em>
              <span>{t('cards.time.left', { span: span(slot.to - now) })}</span>
            </em>
          ) : clash ? (
            <em data-tone="warn">
              <Icon icon={Alert02Icon} size={13} />
              <span>{t('cards.time.clash')}</span>
            </em>
          ) : slot.state && !SETTLED.test(slot.state) ? (
            <em>
              <span>{slot.state}</span>
            </em>
          ) : null}
        </div>
      </li>,
    )
    end = Number.isNaN(end) ? slot.to : Math.max(end, slot.to)
  })
  return (
    <ol className="rc-agenda">
      {lines}
      {!card.done &&
        Array.from({ length: Math.max(0, 3 - slots.length) }, (_, i) => (
          <li key={`wait-${i}`}>
            <time />
            <WaitRows count={1} height={48} />
          </li>
        ))}
    </ol>
  )
}
