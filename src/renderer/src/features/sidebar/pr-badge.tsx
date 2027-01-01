import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionPullRequest, SessionSummary } from '@shared/agent-host'
import type { GitHubReference, PullRequestState } from '@shared/git'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { ReferenceHoverCard } from '@renderer/features/git/gh-reference'
import { PrIcon } from '@renderer/features/git/pr-icon'
import { prStateText } from '@renderer/features/git/pr-text'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { canOpenReferenceTab, handleReferenceClick } from '@renderer/features/git/open-reference'
import { Glyph } from '@renderer/features/shell/glyph'
import { shortAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openBoardSection } from '@renderer/stores/board'
import { loadReference, pullRequestOf, useGitStore, watchReference } from '@renderer/stores/git'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { sessionPullRequests } from './session-prs'

// The most that the list shows; the rest are counted under it.
const LISTED = 8
// The state that still needs someone comes first, so purple means every one is merged.
const ORDER: PullRequestState[] = ['open', 'draft', 'merged', 'closed']

function topState(prs: SessionPullRequest[]): PullRequestState | null {
  return ORDER.find((state) => prs.some((pr) => pr.state === state)) ?? null
}

function referenceOf(pr: SessionPullRequest): GitHubReference {
  return { kind: 'pull', owner: pr.owner, repo: pr.repo, number: pr.number, url: pr.url }
}

/** What a screen reader hears for the badge: how many, and what they are. */
function useBadgeLabel(prs: SessionPullRequest[]): string {
  const { t } = useTranslation('sidebar')
  const failing = prs.filter((pr) => pr.failing).length
  const states = new Set(prs.map((pr) => pr.state))
  const state =
    states.size === 1 && !states.has(null) ? prStateText([...states][0] as PullRequestState) : null
  return [
    t('prs.count', { count: prs.length }),
    state && (prs.length === 1 ? state : t('prs.all', { state })),
    failing > 0 && t('prs.failing', { count: failing }),
  ]
    .filter(Boolean)
    .join(t('prs.separator'))
}

/**
 * A session's pull requests on its row: the icon of the one that most needs someone, the count
 * when there are several, and a red dot for failing checks. On hover, the card of the one, or the
 * list of them.
 */
export function PrBadge({
  summary,
  onOpen,
  onPopupOpenChange,
}: {
  summary: SessionSummary
  /** The badge's card opened, taking the place of the row's own. */
  onOpen: () => void
  /** Reports open/close transitions so the owning row can hold spacing without `:has()`. */
  onPopupOpenChange?: (open: boolean) => void
}) {
  return (
    <PullRequestsBadge
      prs={sessionPullRequests(summary)}
      sessionId={summary.id}
      hostId={hostOfSession(summary)}
      onOpen={onOpen}
      onPopupOpenChange={onPopupOpenChange}
    />
  )
}

/** The badge for a list of pull requests, such as those on a task's branch. */
export function PullRequestsBadge({
  prs,
  sessionId = null,
  sessionIdOf,
  hostId,
  onOpen,
  onPopupOpenChange,
}: {
  prs: SessionPullRequest[]
  /** The owning session for all listed pull requests, when there is one. */
  sessionId?: string | null
  /** Resolves the owning session for an individual pull request, e.g. across a task's steps. */
  sessionIdOf?: (pr: SessionPullRequest) => string | null
  hostId: string | null
  onOpen: () => void
  /** Reports open/close transitions so the owning row can hold spacing without `:has()`. */
  onPopupOpenChange?: (open: boolean) => void
}) {
  const resolveSession = (pr: SessionPullRequest): string | null =>
    sessionIdOf?.(pr) ?? sessionId ?? null
  const label = useBadgeLabel(prs)
  const self = useRef<HTMLSpanElement>(null)
  const [listOpen, setListOpen] = useState(false)
  const [listMounted, setListMounted] = useState(false)
  if (listOpen && !listMounted) setListMounted(true)
  // The host keeps the ones that can still change current while the row is shown.
  const openUrls = prs
    .filter((pr) => pr.state === null || pr.state === 'open' || pr.state === 'draft')
    .map((pr) => pr.url)
    .join('\n')
  useEffect(() => {
    const releases =
      openUrls === '' ? [] : openUrls.split('\n').map((url) => watchReference(url, hostId))
    return () => releases.forEach((release) => release())
  }, [openUrls, hostId])
  // Beside the sidebar, as the row's own card is, so it hides none of the rows.
  const row = () => self.current?.closest('[data-sidebar-row]') ?? self.current
  if (prs.length === 0) return null
  const failing = prs.some((pr) => pr.failing)
  const content: ReactNode = (
    <>
      <PrIcon state={topState(prs)} size={13} />
      {failing && (
        <span
          aria-hidden
          className="absolute top-[2px] left-[11px] size-1.5 rounded-full bg-danger shadow-[0_0_0_1.5px_var(--bg-sidebar)]"
        />
      )}
      {prs.length > 1 && prs.length}
    </>
  )
  const badgeOf = (onClick?: (event: MouseEvent<HTMLSpanElement>) => void) => (
    // As an image, its label goes into the name of the row's button around it.
    <span
      ref={self}
      role="img"
      aria-label={label}
      data-kettu-slot="row-badge"
      data-pr-badge=""
      onClick={onClick}
      className="relative inline-flex h-5 shrink-0 items-center gap-[3px] rounded-[5px] px-[3px] text-[calc(12px*var(--ui-scale))] font-normal text-tertiary tabular-nums hover:bg-selected data-popup-open:bg-selected"
    >
      {content}
    </span>
  )
  const badge = badgeOf()
  const change = (open: boolean) => {
    setListOpen(open)
    if (open) onOpen()
    onPopupOpenChange?.(open)
  }
  if (prs.length === 1) {
    const pr = prs[0]!
    const owner = resolveSession(pr)
    return (
      <ReferenceHoverCard
        reference={referenceOf(pr)}
        sessionId={owner}
        hostId={hostId}
        side="right"
        // A click shows the pull request beside its session, or with a modifier in the browser.
        trigger={badgeOf((event) => {
          if (event.button === 0 && canOpenReferenceTab(pr.url, owner))
            handleReferenceClick(event, pr.url, owner, { fromApp: true })
        })}
        onOpenChange={(open) => {
          if (open) onOpen()
          onPopupOpenChange?.(open)
        }}
      />
    )
  }
  return (
    <HoverCard
      open={listOpen}
      onOpenChange={change}
      onOpenChangeComplete={(open) => {
        if (!open) setListMounted(false)
      }}
    >
      <HoverCardTrigger delay={400} closeDelay={200} render={badge} />
      {listMounted && (
        <HoverCardContent
          side="right"
          align="start"
          sideOffset={10}
          anchor={row}
          className="w-[calc(340px*var(--ui-scale))] p-1.5"
        >
          <PrList
            prs={prs}
            ownerSessionId={sessionId}
            sessionIdOf={resolveSession}
            hostId={hostId}
            onClose={() => setListOpen(false)}
          />
        </HoverCardContent>
      )}
    </HoverCard>
  )
}

function PrList({
  prs,
  ownerSessionId,
  sessionIdOf,
  hostId,
  onClose,
}: {
  prs: SessionPullRequest[]
  ownerSessionId: string | null
  sessionIdOf: (pr: SessionPullRequest) => string | null
  hostId: string | null
  onClose: () => void
}) {
  const { t } = useTranslation('sidebar')
  const listed = prs.slice(0, LISTED)
  const ownerSummary = useSessionsStore((s) =>
    ownerSessionId ? s.byId[ownerSessionId] : undefined,
  )
  return (
    <>
      <div className="px-2 pt-1.5 pb-1 text-small font-medium text-tertiary">
        {t('prs.title', { count: prs.length })}
      </div>
      <ul className="flex flex-col">
        {listed.map((pr) => (
          <li key={pr.url}>
            <PrListItem pr={pr} sessionId={sessionIdOf(pr)} hostId={hostId} onOpen={onClose} />
          </li>
        ))}
      </ul>
      {prs.length > LISTED &&
        (ownerSummary ? (
          <button
            type="button"
            onClick={() => {
              onClose()
              openBoardSection(ownerSummary.id, ownerSummary.projectPath, 'status', {
                expandDrawer: true,
              })
            }}
            className="mt-0.5 flex h-7 w-full items-center gap-1 rounded-lg px-2 text-left text-small text-tertiary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-primary focus-ring"
          >
            <span className="truncate">{t('prs.moreInBoard', { count: prs.length - LISTED })}</span>
            <Glyph icon={ArrowRight01Icon} size={12} className="shrink-0" />
          </button>
        ) : (
          <div className="px-2 pt-1 pb-1.5 text-small text-tertiary">
            {t('prs.more', { count: prs.length - LISTED })}
          </div>
        ))}
    </>
  )
}

function PrListItem({
  pr,
  sessionId,
  hostId,
  onOpen,
}: {
  pr: SessionPullRequest
  sessionId: string | null
  hostId: string | null
  onOpen: () => void
}) {
  const now = useNow()
  const reference = useMemo(() => referenceOf(pr), [pr])
  const details = useGitStore((s) => pullRequestOf(s, hostId, pr.url))
  useEffect(() => loadReference(reference, false, hostId), [reference, hostId])
  const state = details?.state ?? pr.state
  const at = details
    ? details.state === 'merged'
      ? details.mergedAt
      : details.state === 'closed'
        ? details.closedAt
        : details.createdAt || null
    : null
  return (
    <ReferenceHoverCard
      reference={reference}
      sessionId={sessionId}
      hostId={hostId}
      side="right"
      trigger={
        <a
          {...sessionLinkProps(pr.url, sessionId)}
          onClick={(event) =>
            void handleReferenceClick(event, pr.url, sessionId, { onOpen, fromApp: true })
          }
          className="flex h-8 min-w-0 items-center gap-2 rounded-lg px-2 text-small text-primary no-underline outline-none hover:bg-hover focus-ring data-popup-open:bg-hover"
        >
          <PrIcon state={state} size={14} />
          <span className="shrink-0 text-tertiary tabular-nums">
            {pr.repo}#{pr.number}
          </span>
          <span className={cn('min-w-0 flex-1 truncate', !details && 'text-tertiary')}>
            {details?.title ?? ''}
          </span>
          {at !== null && (
            <span className="shrink-0 text-xs text-tertiary">{shortAgo(at, now)}</span>
          )}
        </a>
      }
    />
  )
}
