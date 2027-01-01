import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { githubReferenceOf, type GitHubReference, type IssueState } from '@shared/git'
import { GlideList } from '@renderer/components/glide-list'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import {
  REFERENCE_CARD_DELAY_MS,
  ReferenceHoverCard,
  ReferenceIcon,
  RepositoryReferenceIcon,
} from '@renderer/features/git/gh-reference'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { cn } from '@renderer/lib/utils'
import { issueOf, loadReference, useGitStore } from '@renderer/stores/git'
import { hostOfSession } from '@renderer/stores/sessions'
import { useHostAway } from '@renderer/stores/window-host'
import { linkedIssues } from './row-badges'

// The most that the list shows; the board lists them all.
const LISTED = 8
// The state that still needs someone comes first.
const ORDER: IssueState[] = ['open', 'completed', 'not_planned']

/**
 * The issues linked to a session, on its row: the icon of the one that most needs someone and the
 * count when there are several. On hover, the card of the one, or the list of them. Issues the
 * session only mentioned stay on its board, so the row names only what it works on.
 */
export function IssueBadge({
  summary,
  onOpen,
  onPopupOpenChange,
}: {
  summary: SessionSummary
  /** The badge's card opened, taking the place of the row's own. */
  onOpen: () => void
  onPopupOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('sidebar')
  const hostId = hostOfSession(summary)
  const { links, prs } = summary
  const issues = useMemo(() => linkedIssues({ links, prs }), [links, prs])
  // Only what the list can show is read, and nothing from a computer that is away.
  const away = useHostAway(hostId) !== null
  const urls = away
    ? ''
    : issues
        .slice(0, LISTED)
        .map((issue) => issue.url)
        .join('\n')
  // One string, so the row only draws again when a state it shows changes.
  const states = useGitStore((s) =>
    issues.map((issue) => issueOf(s, hostId, issue.url)?.state ?? '').join('\n'),
  )
  useEffect(() => {
    for (const url of urls === '' ? [] : urls.split('\n')) {
      const ref = githubReferenceOf(url)
      if (ref) loadReference(ref, false, hostId)
    }
  }, [urls, hostId])
  const [listOpen, setListOpen] = useState(false)
  // Mounted until its closing animation ends, not only while open.
  const [listMounted, setListMounted] = useState(false)
  if (listOpen && !listMounted) setListMounted(true)
  const self = useRef<HTMLSpanElement>(null)
  if (issues.length === 0) return null
  const known = states.split('\n').filter((state): state is IssueState => state !== '')
  const top = ORDER.find((state) => known.includes(state)) ?? null
  const label = t('issues.count', { count: issues.length })
  const badge = (
    <span
      ref={self}
      role="img"
      aria-label={label}
      data-kettu-slot="row-badge"
      data-issue-badge=""
      className="relative inline-flex h-5 shrink-0 items-center gap-[3px] rounded-[5px] px-[3px] text-[calc(12px*var(--ui-scale))] font-normal text-tertiary tabular-nums hover:bg-selected data-popup-open:bg-selected"
    >
      {top ? (
        <RepositoryReferenceIcon item={{ kind: 'issue', state: top }} size={13} />
      ) : (
        <ReferenceIcon kind="issue" data={null} size={13} />
      )}
      {issues.length > 1 && issues.length}
    </span>
  )
  if (issues.length === 1) {
    return (
      <ReferenceHoverCard
        reference={issues[0]!}
        sessionId={summary.id}
        hostId={hostId}
        side="right"
        trigger={badge}
        onOpenChange={(open) => {
          if (open) onOpen()
          onPopupOpenChange?.(open)
        }}
      />
    )
  }
  const row = () => self.current?.closest('[data-sidebar-row]') ?? self.current
  return (
    <HoverCard
      open={listOpen}
      onOpenChange={(open) => {
        setListOpen(open)
        if (open) onOpen()
        onPopupOpenChange?.(open)
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setListMounted(false)
      }}
    >
      <HoverCardTrigger delay={REFERENCE_CARD_DELAY_MS} closeDelay={200} render={badge} />
      {listMounted && (
        <HoverCardContent
          side="right"
          align="start"
          sideOffset={10}
          anchor={row}
          className="w-[calc(340px*var(--ui-scale))] p-1.5"
        >
          <div className="px-2 pt-1.5 pb-1 text-small font-medium text-tertiary">
            {t('issues.title', { count: issues.length })}
          </div>
          <GlideList rows="[data-issue-row]" glideClassName="rounded-lg" className="flex flex-col">
            {issues.slice(0, LISTED).map((issue) => (
              <IssueListItem key={issue.url} issue={issue} sessionId={summary.id} hostId={hostId} />
            ))}
          </GlideList>
          {issues.length > LISTED && (
            <div className="px-2 pt-1 pb-1.5 text-small text-tertiary">
              {t('issues.more', { count: issues.length - LISTED })}
            </div>
          )}
        </HoverCardContent>
      )}
    </HoverCard>
  )
}

function IssueListItem({
  issue,
  sessionId,
  hostId,
}: {
  issue: GitHubReference
  sessionId: string
  hostId: string | null
}) {
  const details = useGitStore((s) => issueOf(s, hostId, issue.url))
  return (
    <ReferenceHoverCard
      reference={issue}
      sessionId={sessionId}
      hostId={hostId}
      side="right"
      trigger={
        <a
          {...sessionLinkProps(issue.url, sessionId)}
          data-issue-row=""
          className="flex h-8 min-w-0 items-center gap-2 rounded-lg px-2 text-small text-primary no-underline outline-none focus-ring"
        >
          {details ? (
            <RepositoryReferenceIcon item={{ kind: 'issue', state: details.state }} size={14} />
          ) : (
            <ReferenceIcon kind="issue" data={null} size={14} />
          )}
          <span className="shrink-0 text-tertiary tabular-nums">
            {issue.repo}#{issue.number}
          </span>
          <span className={cn('min-w-0 flex-1 truncate', !details && 'text-tertiary')}>
            {details?.title ?? ''}
          </span>
        </a>
      }
    />
  )
}
