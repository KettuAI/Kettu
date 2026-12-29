import { useTranslation } from 'react-i18next'
import type { ReplyCard } from '@shared/reply-cards'
import { GlideList } from '@renderer/components/glide-list'
import { useCard } from './card-context'
import { CardText, More, StateIcon, WaitRows } from './parts'
import { countChecks, PARTS, readChecks, type Check } from './read-checks'

/**
 * The counts, beside the title where there is room and over the rows where there is not; nothing
 * while all passed, which the rows say already.
 */
export function ChecksSum({ card, beside = false }: { card: ReplyCard; beside?: boolean }) {
  const { t } = useTranslation('session')
  const { narrow } = useCard()
  if (beside !== (!narrow && card.set.title !== undefined && card.done)) return null
  const sum = countChecks(readChecks(card))
  const parts = PARTS.filter((part) => sum[part] > 0)
  const mixed = parts.some((part) => part !== 'ok')
  if (!mixed && !card.set.time) return null
  return (
    <span className="rc-legend rc-sum">
      {mixed &&
        parts.map((part) => (
          <span key={part} data-state={part}>
            <i />
            {t(`cards.checks.${part}`)}
            <b>{sum[part]}</b>
          </span>
        ))}
      {card.set.time && <em>{card.set.time}</em>}
    </span>
  )
}

/** What was checked, a line each: what did not pass first, and the rest folded under it. */
export function Checks({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { memory, remember } = useCard()
  const checks = readChecks(card)
  const sum = countChecks(checks)
  const parts = PARTS.filter((part) => sum[part] > 0)
  const mixed = parts.some((part) => part !== 'ok')
  const loud = checks.filter(({ state }) => state !== 'ok')
  const quiet = checks.filter(({ state }) => state === 'ok')
  const folds = card.done && loud.length > 0 && quiet.length > 0 && card.set.open !== 'all'
  const shown = folds && !memory.all ? loud : [...loud, ...quiet]
  const quietCount = quiet.reduce((all, { count, parts: of }) => all + (of ? 1 : count), 0)
  return (
    <>
      <ChecksSum card={card} />
      {mixed && (
        <div className="rc-cells" aria-hidden>
          {parts.map((part) => (
            <i key={part} data-state={part} style={{ flexGrow: sum[part] }} />
          ))}
        </div>
      )}
      <GlideList rows=".rc-row" className="rc-checks">
        {shown.map((check, i) => (
          <CheckRow key={i} check={check} />
        ))}
        {!card.done && <WaitRows count={1} height={28} />}
      </GlideList>
      {folds && (
        <More
          open={memory.all === true}
          more={t('cards.checks.more', { count: quietCount })}
          onToggle={() => remember({ all: !memory.all })}
        />
      )}
    </>
  )
}

const RECEIVED = /^(?:实际|收到|得到|received|actual|got\b|\+)/i

function CheckRow({ check }: { check: Check }) {
  const { t } = useTranslation('session')
  const [first = '', ...output] = check.detail.split(/\\n|<br\s*\/?>/)
  const aside = [
    check.count > 1 ? t('cards.checks.count', { count: check.count }) : '',
    check.aside,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="rc-row rc-check" data-state={check.state}>
      <StateIcon state={check.state} size={15} />
      <span className="rc-name" data-alone={first === '' || undefined}>
        <CardText>{check.name}</CardText>
      </span>
      {first && (
        <span className="rc-detail">
          <CardText>{first}</CardText>
        </span>
      )}
      {aside && <span className="rc-aside">{aside}</span>}
      {output.length > 0 && (
        <div className="rc-output">
          {output.map((line, i) => (
            <p key={i} data-received={RECEIVED.test(line) || undefined}>
              {line}
            </p>
          ))}
        </div>
      )}
    </div>
  )
}
