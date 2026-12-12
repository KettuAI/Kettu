import { DashboardSpeed02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  SPEED_RECENT,
  displaySpeed,
  endToEndSpeed,
  tokensPerSecond,
  type OutputSpeed,
  type SpeedTotals,
} from '@shared/output-speed'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Glyph } from '@renderer/features/shell/glyph'
import { exactCount, measure } from '@renderer/lib/format'

/**
 * How fast the model writes, on the composer's tray while a turn runs: weighted average for the
 * current turn, falling back to the latest timed request. Clicking opens its speed popover.
 */
export function SpeedButton({
  speed,
  running,
}: {
  speed: OutputSpeed | undefined
  /** A turn runs; an idle session's last speed is old news, so the tray leaves it out. */
  running: boolean
}) {
  const { t } = useTranslation('composer')
  if (!speed || !running) return null
  const shown = displaySpeed(speed)
  const rate = measure(shown.rate)
  const approx = shown.approx
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={t(approx ? 'usage.speed.buttonApprox' : 'usage.speed.button', { rate })}
            className="ui-as-tray-link kettu-tray-link--meter kettu-tray-link--speed"
          />
        }
      >
        <Glyph icon={DashboardSpeed02Icon} size={13} className="kettu-tray-speed__icon" />
        <span className="tabular kettu-tray-speed__value">
          {approx && <span className="kettu-tray-speed__approx">~</span>}
          <span>{rate}</span>
          <span className="kettu-tray-speed__unit">{t('usage.speed.unit')}</span>
        </span>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} className="kettu-pop w-70">
        <SpeedPart speed={speed} />
      </PopoverContent>
    </Popover>
  )
}

function SpeedPart({ speed }: { speed: OutputSpeed }) {
  const { t } = useTranslation('composer')
  const { last, recent, turn } = speed
  const shown = displaySpeed(speed)
  const lastRate = tokensPerSecond(last.tokens, last.ms)
  const e2eRate = endToEndSpeed(last)
  const peak = Math.max(1, ...recent.map((reading) => reading.rate))
  const average = (totals: SpeedTotals) =>
    t(totals.approx > 0 ? 'usage.speed.averageApprox' : 'usage.speed.average', {
      rate: measure(tokensPerSecond(totals.tokens, totals.ms)),
      count: totals.requests,
    })
  const showLastRow = shown.scope === 'turn' && turn.requests > 1
  return (
    <div className="kettu-cache kettu-speed">
      <b>{t('usage.speed.title')}</b>
      <span className="kettu-speed__big tabular">
        <strong>
          {shown.approx && t('usage.speed.about')}
          {measure(shown.rate)}
        </strong>{' '}
        {t('usage.speed.unit')}
      </span>
      <span className="kettu-cache__line tabular">
        {showLastRow
          ? t(shown.approx ? 'usage.speed.turnSummaryApprox' : 'usage.speed.turnSummary', {
              tokens: exactCount(turn.tokens),
              seconds: measure(turn.ms / 1000),
              count: turn.requests,
            })
          : t(last.approx ? 'usage.speed.lastRequestSent' : 'usage.speed.lastRequest', {
              tokens: exactCount(last.tokens),
              seconds: measure(last.ms / 1000),
            })}
      </span>
      <span
        className="kettu-speed__bars"
        style={{ gridTemplateColumns: `repeat(${SPEED_RECENT}, 1fr)` }}
        aria-hidden
      >
        {recent.map((reading, i) => (
          <i
            key={i}
            data-on={i === recent.length - 1 || undefined}
            data-approx={reading.approx || undefined}
            style={{ height: `${Math.max(12, (reading.rate / peak) * 100)}%` }}
          />
        ))}
      </span>
      <span className="kettu-speed__caption">
        {t('usage.speed.recent', { count: recent.length })}
      </span>
      <dl className="kettu-speed__rows tabular">
        {last.firstTokenMs !== null && (
          <>
            <dt>{t('usage.speed.firstToken')}</dt>
            <dd>{t('usage.speed.seconds', { seconds: measure(last.firstTokenMs / 1000) })}</dd>
          </>
        )}
        {e2eRate !== null && (
          <>
            <dt>{t('usage.speed.endToEnd')}</dt>
            <dd>{t('usage.speed.rate', { rate: measure(e2eRate) })}</dd>
          </>
        )}
        {showLastRow && (
          <>
            <dt>{t('usage.speed.latestStep')}</dt>
            <dd>
              {t(last.approx ? 'usage.speed.rateApprox' : 'usage.speed.rate', {
                rate: measure(lastRate),
              })}
            </dd>
          </>
        )}
        <dt>{t('usage.speed.turn')}</dt>
        <dd>{average(speed.turn)}</dd>
        <dt>{t('usage.speed.session')}</dt>
        <dd>{average(speed.session)}</dd>
      </dl>
      <span className="kettu-cache__note">{t('usage.speed.explain')}</span>
    </div>
  )
}
