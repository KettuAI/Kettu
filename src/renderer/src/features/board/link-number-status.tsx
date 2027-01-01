import { useTranslation } from 'react-i18next'
import type { RepositoryReferenceUnavailableReason } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import type { ReferenceNumberLookup } from './use-reference-number'

/** A row that stands for one still on its way. */
export function SkeletonRow() {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 px-2" aria-hidden>
      <Skeleton className="size-3.5 rounded-full" />
      <Skeleton className="h-3 w-10" />
      <Skeleton className="h-3 flex-1" />
    </div>
  )
}

type ReasonKey =
  | 'status.linkDialog.numberRepoNotFound'
  | 'status.linkDialog.numberForbidden'
  | 'status.linkDialog.numberRateLimited'
  | 'status.linkDialog.numberTimeout'
  | 'status.linkDialog.numberNetwork'
  | 'status.linkDialog.numberFailed'

const REASON_KEY: Partial<Record<RepositoryReferenceUnavailableReason, ReasonKey>> = {
  'repo-not-found': 'status.linkDialog.numberRepoNotFound',
  forbidden: 'status.linkDialog.numberForbidden',
  'rate-limited': 'status.linkDialog.numberRateLimited',
  timeout: 'status.linkDialog.numberTimeout',
  network: 'status.linkDialog.numberNetwork',
}

// What asking again may fix; a missing or refused repository stays so until something else changes.
const RETRYABLE: ReadonlySet<RepositoryReferenceUnavailableReason> = new Set([
  'rate-limited',
  'timeout',
  'network',
  'failed',
])

/**
 * Where a bare number is looked up and what each repository said, in words of the app's own:
 * nothing is concluded before every repository answered, and what was found stays shown while
 * the ones that failed can be asked again.
 */
export function NumberStatus({ lookup, hits }: { lookup: ReferenceNumberLookup; hits: number }) {
  const { t } = useTranslation(['board', 'composer'])
  const number = lookup.number ?? ''
  const repos = lookup.repos.map(({ repo }) => `${repo.owner}/${repo.repo}`)
  const lines: string[] = []
  let retry = false
  let account: string | null = null
  if (lookup.done) {
    for (const { repo, answer } of lookup.repos) {
      const name = `${repo.owner}/${repo.repo}`
      // Once a repository has the number, the others that lack it are no news.
      if (answer.status === 'missing') {
        if (hits === 0) lines.push(t('status.linkDialog.numberMissing', { repo: name, number }))
      } else if (answer.status === 'failed') {
        if (answer.reason === 'gh-missing') account = t('composer:githubRefs.ghMissing')
        else if (answer.reason === 'gh-signed-out') account = t('composer:githubRefs.ghSignedOut')
        else {
          const key: ReasonKey = REASON_KEY[answer.reason] ?? 'status.linkDialog.numberFailed'
          lines.push(t(key, { repo: name, number }))
        }
        if (RETRYABLE.has(answer.reason)) retry = true
      }
    }
    if (hits > 1 && !retry) lines.push(t('status.linkDialog.numberPick', { number }))
  }
  return (
    <div className="flex min-w-0 flex-col gap-1 text-small text-tertiary" aria-live="polite">
      <p className="truncate" title={repos.join(', ')}>
        {t('status.linkDialog.numberIn', { number, repos: repos.join(', ') })}
      </p>
      {account && <p>{account}</p>}
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      {retry && (
        <Button variant="outline" size="xs" className="self-start" onClick={lookup.retry}>
          {t('status.linkDialog.retry')}
        </Button>
      )}
    </div>
  )
}
