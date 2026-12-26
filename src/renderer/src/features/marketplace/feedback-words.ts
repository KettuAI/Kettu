// Feedback in words and numbers: which is open, how many ran into it, and the filters of a list.

import { useTranslation } from 'react-i18next'
import { currentLocale } from '@renderer/lib/i18n'
import { openMarketplace } from '@renderer/stores/view'
import { MARKET_PEOPLE_LIMITS, type MarketIssueSummary } from '@shared/market-people'
import type { PluginReportEntry } from '@shared/plugin-activity'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import type { MarketFilter } from './market-ui'
import { askPeople, refreshPeople } from './people-data'
import { issueItem } from './published-keys'
import { currentMarketTab } from './use-step-back'

export const isOpenIssue = (issue: Pick<MarketIssueSummary, 'state'>): boolean =>
  issue.state === 'new' || issue.state === 'seen'

export function openIssue(id: string): void {
  openMarketplace({ item: issueItem(id), tab: currentMarketTab() })
}

/** "12 people ran into this", or how many want a suggestion. */
export function useHitsWord(): (issue: Pick<MarketIssueSummary, 'kind' | 'hits'>) => string {
  const { t } = useTranslation('marketplace')
  return ({ kind, hits }) =>
    t(kind === 'idea' ? 'market.feedback.wants' : 'market.feedback.hits', {
      count: hits,
      value: hits.toLocaleString(currentLocale()),
    })
}

/** The filters of a list of feedback, with how many are under each. */
export function useIssueFilters(issues: readonly MarketIssueSummary[]): MarketFilter[] {
  const { t } = useTranslation('marketplace')
  const open = issues.filter(isOpenIssue).length
  return [
    { id: 'open', label: t('market.feedback.open'), count: open },
    { id: 'closed', label: t('market.feedback.closed'), count: issues.length - open },
  ]
}

export function filterIssues(
  issues: readonly MarketIssueSummary[],
  filter: string | null,
): MarketIssueSummary[] {
  return issues.filter((issue) => !filter || (filter === 'open') === isOpenIssue(issue))
}

/** The record as it is sent: a time, what was done, to what and how often, in plain text. */
export function recordText(entries: readonly PluginReportEntry[]): string {
  return [...entries]
    .sort((a, b) => a.lastAt - b.lastAt)
    .map(({ kind, target, count, lastAt }) =>
      [
        new Date(lastAt).toISOString().slice(5, 19).replace('T', ' '),
        kind,
        target,
        count > 1 ? `x${count}` : '',
      ]
        .filter(Boolean)
        .join('  '),
    )
    .join('\n')
    .slice(0, MARKET_PEOPLE_LIMITS.log)
}

/** Says that one has the same problem or wish, or takes it back; false when it did not work. */
export function useMeToo(): (
  issue: Pick<MarketIssueSummary, 'id' | 'kind'>,
  on: boolean,
) => Promise<boolean> {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  return async (issue, on) => {
    try {
      await askPeople(scope, { do: 'hit', issue: issue.id, on })
      refreshPeople(scope, ['issues', 'issue'])
      if (on) {
        toast(
          t(issue.kind === 'idea' ? 'market.feedback.notedIdea' : 'market.feedback.noted'),
          undefined,
          { tone: 'success' },
        )
      }
      return true
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      return false
    }
  }
}
