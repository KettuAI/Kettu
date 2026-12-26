// The Feedback tab of a work's page: what others ran into or wish for, the open ones first, and
// the way to tell its publisher something. Everyone can read it; writing is for who has the work.

import type { ReactNode } from 'react'
import {
  ArrowRight01Icon,
  Alert02Icon,
  GithubIcon,
  Message01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { IssueRow } from './feedback-parts'
import { filterIssues, openIssue, useHitsWord, useIssueFilters } from './feedback-words'
import { useElsewhere, useGiveFeedback } from './use-feedback'
import { ItemUnread } from './item-frame'
import type { TalkAbout } from './item-social'
import { useListMemory } from './list-memory'
import { FilterBar, MarketButton, MarketEmpty } from './market-ui'
import { glideMarketRows, opens } from './market-rows'
import { usePeople } from './people-data'

export function FeedbackTab({ about }: { about: TalkAbout }) {
  const { t } = useTranslation('marketplace')
  const { listing, mine, installed, repository } = about
  const { data, error, pending, reload } = usePeople(listing ? { do: 'issues', listing } : null)
  const [filter, setFilter] = useListMemory<string | null>(`item.${listing}.issues`, null)
  const { open, dialog } = useGiveFeedback(about)
  const issues = data?.items ?? []
  const filters = useIssueFilters(issues)
  // What was said here before its publisher moved feedback to a repository is all there is.
  const elsewhere = useElsewhere(about) && repository !== null && !mine
  const ask: ReactNode = elsewhere ? (
    <GithubButton repository={repository} />
  ) : mine ? null : installed ? (
    <MarketButton look="main" deed="get" onClick={open}>
      <Icon icon={Message01Icon} size={15} />
      {t('market.feedback.give')}
    </MarketButton>
  ) : (
    <span className="mkt-hint">{t('market.feedback.after')}</span>
  )
  if (pending) return <IssueBones />
  if (error && !data) {
    return <ItemUnread title={t('market.feedback.unread')} error={error} retry={reload} />
  }
  if (issues.length === 0) {
    return (
      <>
        <MarketEmpty
          small
          icon={Message01Icon}
          title={t('market.feedback.none')}
          line={
            elsewhere
              ? t('market.elsewhere.keeps', { name: about.maker?.name ?? '' })
              : t(
                  mine
                    ? 'market.feedback.noneOwn'
                    : installed
                      ? 'market.feedback.noneLine'
                      : 'market.feedback.after',
                )
          }
        >
          {(elsewhere || (installed && !mine)) && ask}
        </MarketEmpty>
        {dialog}
      </>
    )
  }
  const shown = filterIssues(issues, filter)
  return (
    <>
      <FilterBar
        label={t('market.item.tabFeedback')}
        filters={filters}
        value={filter}
        onChange={setFilter}
        end={ask}
      />
      <div ref={glideMarketRows} className="mkt-have">
        {shown.map((issue) => (
          <IssueRow key={issue.id} issue={issue} />
        ))}
        {shown.length === 0 && <p className="mkt-empty">{t('market.feedback.noneHere')}</p>}
      </div>
      {dialog}
    </>
  )
}

function GithubButton({ repository }: { repository: string }) {
  const { t } = useTranslation('marketplace')
  return (
    <a className="mkt-b" {...sessionLinkProps(`${repository}/issues`, null)}>
      <Icon icon={GithubIcon} size={15} />
      {t('market.elsewhere.goGithub')}
    </a>
  )
}

/** The list while it is read, with rows of the size that will stand there. */
export function IssueBones() {
  return (
    <div className="mkt-have mkt-bones mkt-issue-bones" aria-hidden>
      {[62, 48, 70].map((width) => (
        <div key={width} className="mkt-issue">
          <i />
          <div>
            <i style={{ width: `${width}%` }} />
            <i style={{ width: `${width - 20}%` }} />
          </div>
        </div>
      ))}
    </div>
  )
}

/** Many ran into it and its publisher knows: worth saying before anyone installs. */
export function KnownIssueBar({ about }: { about: TalkAbout }) {
  const { t } = useTranslation('marketplace')
  const hits = useHitsWord()
  const known = about.issues?.known
  if (!known) return null
  return (
    <div className="mkt-notice mkt-notice--w mkt-known" {...opens(() => openIssue(known.id))}>
      <Icon icon={Alert02Icon} size={16} />
      <div>
        <b>{known.title}</b>
        <small>
          {hits({ kind: 'bug', hits: known.hits })} · {t('market.feedback.knownLine')}
        </small>
      </div>
      <Icon icon={ArrowRight01Icon} size={15} />
    </div>
  )
}
