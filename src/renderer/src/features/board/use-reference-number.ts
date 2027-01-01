import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  isExactReferenceNumber,
  type GitHubRepository,
  type RepositoryReferenceItem,
  type RepositoryReferenceUnavailableReason,
} from '@shared/git'
import { sessionLinkReferenceOf, type SessionLink } from '@shared/session-links'
import { useBranches } from '@renderer/features/git/use-git-data'
import { SEARCH_DEBOUNCE_MS } from '@renderer/features/session/composer/use-github-ref-picker'
import { hostAt } from '@renderer/lib/host'

/** What one repository answered for the number. */
export type NumberAnswer =
  | { status: 'loading' }
  | { status: 'found'; item: RepositoryReferenceItem; spelled?: GitHubRepository }
  | { status: 'missing'; spelled?: GitHubRepository }
  | { status: 'failed'; reason: RepositoryReferenceUnavailableReason }

export interface NumberRepo {
  /** As GitHub spells it once it answered, as the remote or link spelled it until then. */
  repo: GitHubRepository
  answer: NumberAnswer
}

export interface ReferenceNumberLookup {
  /** The number asked for, or null when the query is no bare number. */
  number: string | null
  repos: NumberRepo[]
  /** True while the folder's remotes are still being read, so the list may yet grow. */
  resolving: boolean
  /** True once the list is whole and every repository answered, whatever it answered. */
  done: boolean
  /** Asks the repositories that failed again, past the host's cache. */
  retry: () => void
}

// The repositories a number is looked up in, at most: each costs one request.
const MAX_REPOS = 6

/** The number a query names alone, as `14841` or `#14841`; null for anything else. */
export function referenceNumberOf(query: string): string | null {
  const match = /^#?([1-9]\d*)$/.exec(query.trim())
  return match && isExactReferenceNumber(match[1]!) ? match[1]! : null
}

const nameOf = (repo: GitHubRepository): string => `${repo.owner}/${repo.repo}`
const keyOf = (repo: GitHubRepository): string => nameOf(repo).toLowerCase()

/**
 * The repositories a bare number may belong to: the folder's own first, then its `upstream`
 * remote (a fork's issues live there), the project's other repositories and those of what the
 * session already links. Titles are never searched in them; only the number is read.
 */
function useNumberRepos(
  folder: string | null,
  currentRepo: GitHubRepository | null,
  repos: readonly GitHubRepository[],
  links: readonly SessionLink[] | undefined,
): { targets: GitHubRepository[]; resolving: boolean } {
  // Read as the dialog opens, so the upstream is known by the time a number is typed. Until the
  // read settles the list may still lack it; a folder that is no repository settles as an error.
  const branches = useBranches(folder ?? '', folder !== null)
  const resolving = folder !== null && branches.data === null && branches.error === null
  const upstream = useMemo(
    () => branches.data?.remotes.find((remote) => remote.name === 'upstream')?.github ?? null,
    [branches.data],
  )
  const targets = useMemo(() => {
    const linked = (links ?? []).flatMap((link) => {
      const ref = sessionLinkReferenceOf(link.url)
      return ref ? [{ owner: ref.owner, repo: ref.repo }] : []
    })
    const seen = new Map<string, number>()
    const out: GitHubRepository[] = []
    for (const repo of [currentRepo, upstream, ...repos, ...linked]) {
      if (!repo) continue
      const key = keyOf(repo)
      const at = seen.get(key)
      if (at === undefined) {
        seen.set(key, out.length)
        out.push({ owner: repo.owner, repo: repo.repo })
      } else if (nameOf(out[at]!) === key && nameOf(repo) !== key) {
        // A remote often spells it in lower case; a link keeps GitHub's spelling.
        out[at] = { owner: repo.owner, repo: repo.repo }
      }
    }
    return out.slice(0, MAX_REPOS)
  }, [currentRepo, upstream, repos, links])
  return { targets, resolving }
}

/**
 * Looks a bare number up in each repository it may belong to, reading only that number. An
 * answer that arrives after the number, the host or the repositories changed is dropped.
 */
export function useReferenceNumber(
  hostId: string | null,
  query: string,
  folder: string | null,
  currentRepo: GitHubRepository | null,
  repos: readonly GitHubRepository[],
  links: readonly SessionLink[] | undefined,
): ReferenceNumberLookup {
  const number = referenceNumberOf(query)
  const { targets, resolving } = useNumberRepos(folder, currentRepo, repos, links)
  // What the answers belong to: one of another number, host or set of repositories is never shown.
  const base = `${hostId ?? ''}\0${number ?? ''}\0${targets.map(keyOf).join(',')}`
  const [answers, setAnswers] = useState<ReadonlyMap<string, NumberAnswer>>(() => new Map())
  const [attempt, setAttempt] = useState({ base: '', n: 0 })
  const retrying = attempt.base === base ? attempt.n : 0
  const generation = useRef(0)
  const latest = useRef(answers)

  useEffect(() => {
    const at = ++generation.current
    if (number === null) return
    const ask = () => {
      for (const repo of targets) {
        const key = `${base}\0${keyOf(repo)}`
        // A retry asks again only where the last answer was a failure.
        if (retrying > 0 && latest.current.has(key)) continue
        hostAt(hostId, 'git.searchReferences', {
          owner: repo.owner,
          repo: repo.repo,
          query: number,
          exact: true,
          ...(retrying > 0 ? { fresh: true } : {}),
        })
          .then((result): NumberAnswer => {
            if (result.kind === 'unavailable') return { status: 'failed', reason: result.reason }
            // An older host searches instead, so only the very number of this repository counts.
            const item = result.items.find(
              (entry) =>
                String(entry.number) === number &&
                keyOf({ owner: entry.owner, repo: entry.repo }) === keyOf(repo),
            )
            // GitHub's own spelling, from the answer or else from the address it gave.
            const spelled = result.repository ?? (item && { owner: item.owner, repo: item.repo })
            const answer: NumberAnswer = item ? { status: 'found', item } : { status: 'missing' }
            return spelled ? { ...answer, spelled } : answer
          })
          .catch((): NumberAnswer => ({ status: 'failed', reason: 'failed' }))
          .then((answer) => {
            if (generation.current !== at) return
            setAnswers((current) => {
              const next = new Map([...current].filter(([k]) => k.startsWith(`${base}\0`)))
              next.set(key, answer)
              latest.current = next
              return next
            })
          })
      }
    }
    // Typing a number passes through its prefixes, which are not asked; a retry asks at once.
    const timer = setTimeout(ask, retrying > 0 ? 0 : SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
    // `targets` is read through `base`, so a new array of the same repositories asks nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, retrying])

  const retry = useCallback(() => {
    // The failed ones show as loading again at once; what was found stays.
    setAnswers((current) => {
      const next = new Map([...current].filter(([, answer]) => answer.status !== 'failed'))
      latest.current = next
      return next
    })
    setAttempt((last) => ({ base, n: last.base === base ? last.n + 1 : 1 }))
  }, [base])

  return useMemo(() => {
    const list = targets.map((repo): NumberRepo => {
      const answer = answers.get(`${base}\0${keyOf(repo)}`) ?? ({ status: 'loading' } as const)
      const spelled = 'spelled' in answer ? answer.spelled : undefined
      return { repo: spelled ?? repo, answer }
    })
    return {
      number,
      repos: list,
      resolving,
      done: !resolving && list.every(({ answer }) => answer.status !== 'loading'),
      retry,
    }
  }, [targets, answers, base, number, resolving, retry])
}
