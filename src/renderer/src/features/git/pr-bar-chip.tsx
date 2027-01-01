import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import {
  githubReferenceOf,
  isMergeRequest,
  pullRequestNumberPrefix,
  type PullRequest,
} from '@shared/git'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { useHeaderChip } from '@renderer/features/session/header-chip'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { handleReferenceClick } from './open-reference'
import { longAgo } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { useGitStore } from '@renderer/stores/git'
import { ReferenceHoverCard } from './gh-reference'
import { PrIcon } from './pr-icon'
import { PILL } from './pr-part'
import { BADGE, prStateText } from './pr-text'

const CHECKS_KEY = {
  passing: 'pr.checks.passing',
  failing: 'pr.checks.failing',
  pending: 'pr.checks.pending',
} as const

/** The branch's pull or merge request as a chip in the session's top bar; it opens it and shows its card. */
export function PrBarChip({
  projectPath,
  sessionId,
}: {
  projectPath: string
  sessionId?: string | null
}) {
  const { t } = useTranslation('git')
  const draw = useHeaderChip()
  const resolvedSessionId = useLinkSessionId(sessionId)
  const pr = useGitStore((s) => s.currentPr[projectPath] ?? null)
  if (!pr) return null
  const mr = isMergeRequest(pr)
  const prefix = pullRequestNumberPrefix(pr)
  const live = pr.state === 'open' || pr.state === 'draft'
  const state =
    live && pr.checks.state !== 'none' ? t(CHECKS_KEY[pr.checks.state]) : prStateText(pr.state)
  const label = t(mr ? 'status.mergeRequestState' : 'status.pullRequestState', {
    number: pr.number,
    state,
  })
  const reference = githubReferenceOf(pr.url)
  const icon = (size = 14) => (
    <PrIcon
      state={pr.state}
      kind={mr ? 'mr' : 'pr'}
      size={size > 14 ? 16 : size > 13 ? 14 : size > 12 ? 13 : 12}
    />
  )
  const chip = draw(
    <a
      {...sessionLinkProps(pr.url, resolvedSessionId)}
      onClick={(event) => void handleReferenceClick(event, pr.url, resolvedSessionId)}
      aria-label={label}
      className="ks-chip ks-pr-chip app-region-no-drag"
    >
      {icon()}
      <span className="ks-chip__num tabular">
        {prefix}
        {pr.number}
      </span>
    </a>,
    { id: 'pr', label, tone: pr.state, count: `${prefix}${pr.number}` },
    icon,
  )
  if (reference) {
    return (
      <ReferenceHoverCard
        reference={reference}
        sessionId={resolvedSessionId}
        hostId={hostOfPath(projectPath)}
        trigger={chip}
      />
    )
  }
  return <MergeRequestHoverCard pr={pr} sessionId={resolvedSessionId} trigger={chip} />
}

function MergeRequestHoverCard({
  pr,
  sessionId,
  trigger,
}: {
  pr: PullRequest
  sessionId: string | null | undefined
  trigger: ReactElement
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const done = pr.state === 'merged' || pr.state === 'closed'
  const timestamp = done
    ? (pr.mergedAt ?? pr.closedAt ?? pr.updatedAt)
    : pr.createdAt || pr.updatedAt
  const when =
    timestamp > 0
      ? done
        ? t(pr.state === 'merged' ? 'prPart.mergedAgo' : 'prPart.closedAgo', {
            when: longAgo(timestamp, now),
          })
        : t('prCard.opened', { when: longAgo(timestamp, now) })
      : null
  const fullRepo = pr.owner ? `${pr.owner}/${pr.repo}` : pr.repo
  return (
    <HoverCard>
      <HoverCardTrigger delay={400} closeDelay={200} render={trigger} />
      <HoverCardContent side="bottom" align="end" sideOffset={8} className="w-80 p-3">
        <div className="flex items-center gap-1.5 text-small text-tertiary">
          <PrIcon state={pr.state} kind="mr" size={14} />
          <span className="min-w-0 truncate" title={fullRepo}>
            {fullRepo}
          </span>
          <span className="shrink-0 font-medium text-secondary tabular">!{pr.number}</span>
          <span className={cn(PILL, 'ml-auto shrink-0', BADGE[pr.state])}>
            {prStateText(pr.state)}
          </span>
        </div>
        <a
          {...sessionLinkProps(pr.url, sessionId)}
          onClick={(event) => void handleReferenceClick(event, pr.url, sessionId)}
          title={pr.title}
          className="mt-1.5 block rounded-sm text-control leading-snug font-medium text-primary outline-none hover:underline focus:underline"
        >
          <span className="line-clamp-2">{pr.title}</span>
        </a>
        {(pr.head || pr.base) && (
          <div className="mt-2 flex min-w-0 items-center gap-1.5 text-caption text-tertiary">
            <code className="min-w-0 truncate rounded-md bg-subtle px-1.5 py-px font-mono text-code-sm text-secondary">
              {pr.head}
            </code>
            <span aria-hidden>→</span>
            <code className="min-w-0 truncate rounded-md bg-subtle px-1.5 py-px font-mono text-code-sm text-secondary">
              {pr.base}
            </code>
          </div>
        )}
        {(pr.author || when) && (
          <div className="mt-2 flex items-center gap-1.5 text-caption text-tertiary">
            {pr.author && <span className="truncate">{pr.author.login}</span>}
            {pr.author && when && <span aria-hidden>·</span>}
            {when && <span className="truncate">{when}</span>}
          </div>
        )}
      </HoverCardContent>
    </HoverCard>
  )
}
