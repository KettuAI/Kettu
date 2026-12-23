import { DashboardSpeed02Icon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import {
  SPEED_BASIS,
  SPEED_RECENT,
  displaySpeed,
  generationSpeed,
  tokensPerSecond,
  type OutputSpeed,
  type SpeedSample,
  type SpeedTotals,
} from '@shared/output-speed'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import type { ThemedTrigger } from '@renderer/features/theme-components/active'
import { Glyph } from '@renderer/features/shell/glyph'
import { exactCount, measure } from '@renderer/lib/format'

/**
 * How fast the model answers, resident on the composer's tray whenever a speed reading is
 * available: the latest turn's time-weighted average, falling back to the latest request,
 * remaining visible after the turn ends and across session switches. Clicking opens its speed
 * popover.
 */
export function SpeedButton({
  speed,
  trigger,
}: {
  speed: OutputSpeed | null | undefined
  trigger?: ThemedTrigger
}) {
  const { t } = useTranslation('composer')
  if (!speed) return null
  const shown = displaySpeed(speed)
  const rate = measure(shown.rate)
  const approx = shown.approx
  return (
    <Popover>
      <PopoverTrigger
        nativeButton={trigger?.native ?? true}
        render={
          trigger?.element ?? (
            <button
              type="button"
              aria-label={t(approx ? 'usage.speed.buttonApprox' : 'usage.speed.button', { rate })}
              className="ui-as-tray-link kettu-tray-link--meter kettu-tray-link--speed"
            />
          )
        }
      >
        {!trigger && (
          <>
            <Glyph icon={DashboardSpeed02Icon} size={13} className="kettu-tray-speed__icon" />
            <span className="tabular kettu-tray-speed__value">
              {approx && <span className="kettu-tray-speed__approx">~</span>}
              <span>{rate}</span>
              <span className="kettu-tray-speed__unit">{t('usage.speed.unit')}</span>
            </span>
          </>
        )}
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} className="kettu-pop w-72">
        <SpeedPart speed={speed} />
      </PopoverContent>
    </Popover>
  )
}

/**
 * The latest request's time from sending to its end, and the wait for its first token within it.
 * Speed kept by an older host timed streamed output from its first token, so its wait comes on top.
 */
function requestTime(
  speed: OutputSpeed,
  last: SpeedSample,
): { total: number; wait: number | null } {
  const wait = last.firstTokenMs
  if (speed.basis === SPEED_BASIS || last.approx) return { total: last.ms, wait }
  return { total: last.ms + (wait ?? 0), wait }
}

function SpeedPart({ speed }: { speed: OutputSpeed }) {
  const { t } = useTranslation('composer')
  const { last, recent, turn, session, firstToken } = speed
  const shown = displaySpeed(speed)
  const average = (totals: SpeedTotals) =>
    t(totals.approx > 0 ? 'usage.speed.averageApprox' : 'usage.speed.average', {
      rate: measure(tokensPerSecond(totals.tokens, totals.ms)),
      count: totals.requests,
    })
  const turnRate = shown.scope === 'turn' ? shown.rate : null
  // A few readings leave headroom instead of a full-height bar, since there is nothing to compare.
  const peak =
    Math.max(1, turnRate ?? 0, ...recent.map((reading) => reading.rate)) *
    (recent.length < 4 ? 1.8 : 1.12)
  const averageAt = turnRate !== null && recent.length > 1 ? (turnRate / peak) * 100 : null
  const { total, wait } = requestTime(speed, last)
  const generating = wait === null ? total : Math.max(0, total - wait)
  const generationRate = generationSpeed(last)
  const seconds = (ms: number) => t('usage.speed.seconds', { seconds: measure(ms / 1000) })
  const showSession = session.requests > (shown.scope === 'turn' ? turn.requests : 1)
  return (
    <div className="kettu-speed tabular">
      <div className="kettu-speed__head">
        <b>{t('usage.speed.title')}</b>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="kettu-speed__info"
                aria-label={t('usage.speed.infoLabel')}
              />
            }
          >
            <Glyph icon={InformationCircleIcon} size={14} />
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-60">
            {t('usage.speed.explain')}
          </TooltipContent>
        </Tooltip>
      </div>
      <span className="kettu-speed__big">
        <strong>
          {shown.approx && <em>{t('usage.speed.about')}</em>}
          {measure(shown.rate)}
        </strong>
        {t('usage.speed.unit')}
      </span>
      <span className="kettu-speed__basis">
        {shown.scope === 'turn'
          ? t('usage.speed.turnBasis', { count: turn.requests, tokens: exactCount(turn.tokens) })
          : t('usage.speed.lastBasis', { tokens: exactCount(last.tokens) })}
      </span>
      <div className="kettu-speed__plot">
        <div
          className="kettu-speed__bars"
          style={{ gridTemplateColumns: `repeat(${SPEED_RECENT}, 1fr)` }}
        >
          {recent.map((reading, i) => (
            <Tooltip key={i}>
              <TooltipTrigger
                render={
                  <i
                    data-on={i === recent.length - 1 || undefined}
                    data-approx={reading.approx || undefined}
                    style={{ '--h': `${(reading.rate / peak) * 100}%` } as CSSProperties}
                  />
                }
              />
              <TooltipContent side="top" className="tabular">
                {reading.tokens === undefined
                  ? t(reading.approx ? 'usage.speed.rateApprox' : 'usage.speed.rate', {
                      rate: measure(reading.rate),
                    })
                  : t('usage.speed.reading', {
                      rate: measure(reading.rate),
                      tokens: exactCount(reading.tokens),
                    })}
              </TooltipContent>
            </Tooltip>
          ))}
          {Array.from({ length: Math.max(0, SPEED_RECENT - recent.length) }, (_, i) => (
            <i key={`empty-${i}`} data-empty aria-hidden />
          ))}
        </div>
        {averageAt !== null && (
          <span
            className="kettu-speed__avg"
            style={{ '--y': `${averageAt}%` } as CSSProperties}
            aria-hidden
          />
        )}
      </div>
      <span className="kettu-speed__caption">
        <span>{t('usage.speed.recent', { count: recent.length })}</span>
        {averageAt !== null && (
          <span className="kettu-speed__legend">{t('usage.speed.turnAverage')}</span>
        )}
      </span>
      <div className="kettu-speed__section">
        <div className="kettu-speed__section-head">
          <span>{shown.scope === 'turn' ? t('usage.speed.latest') : t('usage.speed.took')}</span>
          <span>
            {shown.scope === 'turn'
              ? t('usage.speed.latestMeta', {
                  tokens: exactCount(last.tokens),
                  seconds: measure(total / 1000),
                })
              : seconds(total)}
          </span>
        </div>
        <div className="kettu-speed__split" aria-hidden>
          {wait !== null && <i data-part="wait" style={{ flexGrow: wait }} />}
          <i data-part="generate" style={{ flexGrow: generating }} />
        </div>
        {wait !== null && (
          <div className="kettu-speed__parts">
            <span>
              <i className="kettu-speed__swatch" data-part="wait" />
              {t('usage.speed.waiting')}
              <b>{seconds(wait)}</b>
            </span>
            <span>
              <i className="kettu-speed__swatch" data-part="generate" />
              {t('usage.speed.generating')}
              <b>{seconds(generating)}</b>
            </span>
          </div>
        )}
        {generationRate !== null && (
          <dl className="kettu-speed__rows">
            <dt>{t('usage.speed.generationOnly')}</dt>
            <dd>{t('usage.speed.rate', { rate: measure(generationRate) })}</dd>
          </dl>
        )}
      </div>
      {(showSession || firstToken) && (
        <dl className="kettu-speed__rows" data-foot>
          {showSession && (
            <>
              <dt>{t('usage.speed.sessionAverage')}</dt>
              <dd>{average(session)}</dd>
            </>
          )}
          {firstToken && (
            <>
              <dt>{t('usage.speed.firstTokenAverage')}</dt>
              <dd>
                {t('usage.speed.firstTokenAverageValue', {
                  seconds: measure(firstToken.ms / firstToken.requests / 1000),
                  count: firstToken.requests,
                })}
              </dd>
            </>
          )}
        </dl>
      )}
    </div>
  )
}
