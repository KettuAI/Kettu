// Monthly provider usage cards under Plan limits on the Usage view.

import { useMemo } from 'react'
import { Calendar03Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ProviderUsageCardStats } from '@shared/usage'
import { Icon } from '@renderer/components/affect/app-shell'
import { PlanRings } from '@renderer/components/plan-rings'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { longAgo, tokens } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { formatCurrencyAmount, formatCurrencyList, monthWindow } from './currency'
import { planColumns } from './plan-cards'
import { PassedKey } from './plan-limits'
import { ProviderMark } from './provider-mark'
import { resolveProviderMeta, type ProviderMeta } from './provider-meta'

const RINGS = 80

export function ProviderCards({
  stats,
  catalog,
  selectedProvider,
  onSelectProvider,
}: {
  stats: readonly ProviderUsageCardStats[]
  catalog: ReadonlyMap<string, ProviderMeta>
  selectedProvider: string | 'all'
  onSelectProvider: (provider: string | 'all') => void
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const now = useNow()
  const month = useMemo(() => monthWindow(now), [now])

  const cards = useMemo(() => {
    const byId = new Map<string, ProviderUsageCardStats>()
    for (const row of stats) {
      if (row.provider) byId.set(row.provider, row)
    }
    return [...byId.values()]
      .map((row) => ({ row, meta: resolveProviderMeta(row.provider, catalog) }))
      .sort(
        (a, b) =>
          b.row.monthRequests - a.row.monthRequests || b.row.monthTokens - a.row.monthTokens,
      )
  }, [stats, catalog])

  if (cards.length === 0) return null

  const latestBalanceRead = cards.reduce<number | null>((latest, { meta }) => {
    const at = meta.balance?.readAt ?? null
    if (at === null) return latest
    return latest === null || at > latest ? at : latest
  }, null)
  const hasAnyBudget = cards.some(
    ({ meta }) => !meta.local && meta.monthlyBudget && meta.monthlyBudget.amount > 0,
  )
  const columns = planColumns(cards.length)
  const headParts = [
    t('providers.count', { count: cards.length }),
    t('providers.thisMonth'),
    latestBalanceRead !== null
      ? t('providers.balanceRead', { ago: longAgo(latestBalanceRead, now) })
      : null,
  ].filter(Boolean)

  return (
    <section className="k-u-sec k-u-span-12" aria-labelledby="provider-usage-title">
      <header className="k-u-sec__head">
        <h2 id="provider-usage-title">{t('providers.title')}</h2>
        <span className="k-u-meta">{headParts.join(' · ')}</span>
        {hasAnyBudget && (
          <span className="k-u-sec__keys">
            <span className="k-u-key">
              <PassedKey />
              {t('providers.passedKey')}
            </span>
          </span>
        )}
      </header>
      <div className="k-u-plans" data-cols={columns}>
        {cards.map(({ row, meta }) => {
          const selected = selectedProvider === meta.id
          const monthCost = formatCurrencyList(row.monthCosts, null)
          const todayCost = formatCurrencyList(row.todayCosts, null)
          const budget =
            !meta.local && meta.monthlyBudget && meta.monthlyBudget.amount > 0
              ? meta.monthlyBudget
              : null
          const budgetCurrency = budget?.currency.toUpperCase() ?? null
          const budgetSpent =
            budget && budgetCurrency ? (row.monthCosts[budgetCurrency] ?? 0) : null
          const budgetPercent =
            budget && budgetSpent !== null ? Math.round((budgetSpent / budget.amount) * 100) : null
          const budgetLevel: 'ok' | 'warn' | 'bad' =
            budgetPercent !== null && budgetPercent >= 95
              ? 'bad'
              : budgetPercent !== null && budgetPercent >= 75
                ? 'warn'
                : 'ok'
          const projected =
            budget && budgetSpent !== null && month.passed >= 0.05
              ? budgetSpent / month.passed
              : null
          const overPace = budget !== null && projected !== null && projected > budget.amount

          const monthPrimary =
            budget && budgetSpent !== null
              ? formatCurrencyAmount(budgetSpent, budget.currency)
              : (monthCost.text ?? tokens(row.monthTokens, tokenUnit))
          const monthSub =
            budget && budgetPercent !== null
              ? projected !== null
                ? t('providers.budgetPace', {
                    percent: budgetPercent,
                    projected: formatCurrencyAmount(projected, budget.currency),
                  })
                : t('providers.budgetShare', { percent: budgetPercent })
              : monthCost.text
                ? t('providers.tokensAndRequests', {
                    tokens: tokens(row.monthTokens, tokenUnit),
                    requests: tokens(row.monthRequests, tokenUnit),
                  })
                : t('providers.requestsNoPrice', {
                    requests: tokens(row.monthRequests, tokenUnit),
                  })

          const todayPrimary =
            todayCost.text ?? (row.todayTokens > 0 ? tokens(row.todayTokens, tokenUnit) : '0')
          const todaySub = todayCost.text
            ? t('providers.tokensCount', { tokens: tokens(row.todayTokens, tokenUnit) })
            : t('providers.requestsCount', { requests: tokens(row.todayRequests, tokenUnit) })

          return (
            <article
              key={meta.id}
              tabIndex={0}
              role="button"
              aria-pressed={selected}
              aria-label={meta.name}
              className="k-u-card k-u-plan kp-provider-card"
              data-selected={selected || undefined}
              onClick={() => onSelectProvider(selected ? 'all' : meta.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onSelectProvider(selected ? 'all' : meta.id)
                }
              }}
            >
              <div className="k-u-plan__head">
                <header>
                  <ProviderMark
                    provider={meta.id}
                    icon={meta.icon}
                    local={meta.local}
                    size={16}
                    boxSize={18}
                  />
                  <b>{meta.name}</b>
                  <span className="k-u-tier">
                    {meta.local ? t('providers.localTier') : t('providers.apiTier')}
                  </span>
                </header>
              </div>
              <div className="k-u-plan__body">
                {budget && budgetPercent !== null && (
                  <PlanRings
                    rings={[
                      {
                        id: 'budget',
                        percent: Math.min(100, budgetPercent),
                        level: budgetLevel,
                        passed: month.passed,
                      },
                    ]}
                    size={RINGS}
                    stroke={7.5}
                    gap={0}
                    className="k-u-rings"
                  />
                )}
                <div className="k-u-plan__lines" data-two="">
                  <div className="k-u-plan__window">
                    <span className="k-u-plan__line">
                      <span className="k-u-plan__win">{t('providers.thisMonth')}</span>
                      <b className="k-num" data-level={budget ? budgetLevel : undefined}>
                        {monthPrimary}
                      </b>
                      {budget && (
                        <small className="k-num">
                          / {formatCurrencyAmount(budget.amount, budget.currency)}
                        </small>
                      )}
                    </span>
                    <span className="k-u-plan__below" data-out={overPace || undefined}>
                      {monthSub}
                    </span>
                  </div>
                  <div className="k-u-plan__window">
                    <span className="k-u-plan__line">
                      <span className="k-u-plan__win">{t('providers.today')}</span>
                      <b className="k-num">{todayPrimary}</b>
                    </span>
                    <span className="k-u-plan__below">{todaySub}</span>
                  </div>
                </div>
              </div>
              <div className="k-u-plan__end">
                <span className="k-u-plan__next">
                  <Icon icon={Calendar03Icon} size={13} />
                  <b className="k-num">{t('providers.daysLeft', { count: month.daysLeft })}</b>
                  <span>· {t('providers.untilMonthEnd')}</span>
                </span>
                <span className="k-u-plan__extras">
                  {meta.balance ? (
                    <span className="k-u-plan__extra">
                      <span>{t('providers.balance')}</span>
                      <b className="k-num">
                        {formatCurrencyAmount(meta.balance.amount, meta.balance.currency)}
                      </b>
                    </span>
                  ) : meta.local ? (
                    <span className="k-u-plan__extra">
                      <span>{t('noPrice')}</span>
                    </span>
                  ) : null}
                </span>
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
