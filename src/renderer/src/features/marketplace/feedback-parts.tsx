// Feedback on a work: one line of a list, how far each is, and the open and closed ones apart.

import { useTranslation } from 'react-i18next'
import type { MarketIssueSummary, MarketPerson } from '@shared/market-people'
import { MakerAvatar } from './market-person'
import { personMaker } from './makers'
import { MarketStatus } from './market-ui'
import { opens } from './market-rows'
import { saidAt, usePersonWord } from './tip-words'
import { WorkTile } from './work-here'
import { useWorkName } from './use-work'
import { openIssue, useHitsWord } from './feedback-words'

/** How far it is, as its reporter reads it, or as the publisher it waits for does. */
export function IssueState({ issue, mine = false }: { issue: MarketIssueSummary; mine?: boolean }) {
  const { t } = useTranslation('marketplace')
  switch (issue.state) {
    case 'fixed':
      return (
        <MarketStatus tone="ok">
          {issue.fixedIn
            ? t('market.feedback.state.fixed', { version: issue.fixedIn })
            : t('market.feedback.event.fixedNow')}
        </MarketStatus>
      )
    case 'declined':
      return <MarketStatus tone="off">{t('market.feedback.state.declined')}</MarketStatus>
    case 'seen':
      return (
        <MarketStatus tone="seen">
          {t(
            mine
              ? 'market.feedback.state.seenMine'
              : issue.kind === 'idea'
                ? 'market.feedback.state.seenIdea'
                : 'market.feedback.state.seen',
          )}
        </MarketStatus>
      )
    case 'new':
      return (
        <MarketStatus tone={mine ? 'warn' : 'off'}>
          {t(mine ? 'market.feedback.state.newMine' : 'market.feedback.state.new')}
        </MarketStatus>
      )
  }
}

export function PersonAvatar({ person, size }: { person: MarketPerson; size: number }) {
  const { t } = useTranslation('marketplace')
  return <MakerAvatar maker={personMaker(person, t('market.person.someone'))} size={size} />
}

/** One piece of feedback in a list; `mine` is the publisher's own, which names the work. */
export function IssueRow({ issue, mine = false }: { issue: MarketIssueSummary; mine?: boolean }) {
  const { t } = useTranslation('marketplace')
  const hits = useHitsWord()
  const person = usePersonWord()
  const workName = useWorkName()
  const facts = [
    mine ? workName(issue.listing) : hits(issue),
    person(issue.by),
    saidAt(issue.at),
    issue.replies > 0 &&
      t('market.feedback.replies', { count: issue.replies, value: issue.replies }),
  ]
  return (
    <div className="mkt-issue" {...opens(() => openIssue(issue.id))}>
      {mine ? <WorkTile work={issue.listing} /> : <PersonAvatar person={issue.by} size={30} />}
      <div>
        <b title={issue.title}>{issue.title}</b>
        <small>{facts.filter(Boolean).join(' · ')}</small>
      </div>
      {mine && <span className="mkt-issue__n">{hits(issue)}</span>}
      <IssueState issue={issue} mine={mine} />
    </div>
  )
}
