import { useTranslation } from 'react-i18next'
import type { ReplyCard } from '@shared/reply-cards'
import { GlideList } from '@renderer/components/glide-list'
import { useCard } from './card-context'
import { CardText, More, StateIcon, WaitRows } from './parts'
import { countChecks, PARTS, readChecks, type Check } from './read-checks'

/** What was checked: how many passed at a glance, what did not in full, the rest folded. */
export function Checks({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { memory, remember } = useCard()
  const checks = readChecks(card)
  const sum = countChecks(checks)
  const parts = PARTS.filter((part) => sum[part] > 0)
  const total = parts.reduce((all, part) => all + sum[part], 0)
  const loud = checks.filter(({ state }) => state !== 'ok')
  const quiet = checks.filter(({ state }) => state === 'ok')
  const folds = card.done && loud.length > 0 && quiet.length > 0 && card.set.open !== 'all'
  const shown = folds && !memory.all ? loud : [...loud, ...quiet]
  const quietCount = quiet.reduce((all, { count, parts: of }) => all + (of ? 1 : count), 0)
  return (
    <>
      <div className="rc-cells" data-bar={total > 90 || undefined} aria-hidden>
        {/* A cell for each check while they can be told apart, else a bar. */}
        {total > 90
          ? parts.map((part) => <i key={part} data-state={part} style={{ flexGrow: sum[part] }} />)
          : parts.flatMap((part) =>
              Array.from({ length: sum[part] }, (_, i) => <i key={part + i} data-state={part} />),
            )}
      </div>
      <div className="rc-legend rc-sum">
        {parts.map((part) => (
          <span key={part} data-state={part}>
            <i />
            {t(`cards.checks.${part}`)}
            <b>{sum[part]}</b>
          </span>
        ))}
        {card.set.time && <em>{card.set.time}</em>}
      </div>
      <GlideList rows=".rc-row" className="rc-checks">
        {shown.map((check, i) => (
          <CheckRow key={i} check={check} />
        ))}
        {!card.done && <WaitRows count={1} height={40} />}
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
      <StateIcon state={check.state} size={16} />
      <div>
        <span className="rc-name">
          <CardText>{check.name}</CardText>
        </span>
        {first && (
          <p>
            <CardText>{first}</CardText>
          </p>
        )}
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
      {aside && <span className="rc-aside">{aside}</span>}
    </div>
  )
}
