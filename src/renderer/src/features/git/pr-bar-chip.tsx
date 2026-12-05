import { useTranslation } from 'react-i18next'
import { githubReferenceOf } from '@shared/git'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useGitStore } from '@renderer/stores/git'
import { ReferenceHoverCard } from './gh-reference'
import { PrIcon } from './pr-icon'
import { prStateText } from './pr-text'

const CHECKS_KEY = {
  passing: 'pr.checks.passing',
  failing: 'pr.checks.failing',
  pending: 'pr.checks.pending',
} as const

/** The branch's pull request as a chip in the session's top bar; it opens it and shows its card. */
export function PrBarChip({
  projectPath,
  sessionId,
}: {
  projectPath: string
  sessionId?: string | null
}) {
  const { t } = useTranslation('git')
  const resolvedSessionId = useLinkSessionId(sessionId)
  const pr = useGitStore((s) => s.currentPr[projectPath] ?? null)
  if (!pr) return null
  const live = pr.state === 'open' || pr.state === 'draft'
  const state =
    live && pr.checks.state !== 'none' ? t(CHECKS_KEY[pr.checks.state]) : prStateText(pr.state)
  const label = t('status.pullRequestState', { number: pr.number, state })
  const reference = githubReferenceOf(pr.url)
  const chip = (
    <a
      {...sessionLinkProps(pr.url, resolvedSessionId)}
      aria-label={label}
      className="ks-chip ks-pr-chip app-region-no-drag"
    >
      <PrIcon state={pr.state} size={13} className="text-current" />
      <span className="ks-chip__num tabular">#{pr.number}</span>
    </a>
  )
  if (!reference) return chip
  return (
    <ReferenceHoverCard
      reference={reference}
      sessionId={resolvedSessionId}
      hostId={hostOfPath(projectPath)}
      trigger={chip}
    />
  )
}
