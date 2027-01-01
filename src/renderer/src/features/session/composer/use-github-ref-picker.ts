import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  GitHubRepository,
  RepositoryReferenceSearchResult,
  RepositoryReferenceUnavailableReason,
} from '@shared/git'
import { hostAt } from '@renderer/lib/host'
import { mergeMultiRepoReferenceResults, type GitHubRefRow } from './github-picker'

// Debounce remote `gh` searches while typing so cached recent items filter instantaneously.
export const SEARCH_DEBOUNCE_MS = 200
// Short client-side cache for each repository's recent issues/PRs so reopening `#` is instant.
const CLIENT_CACHE_MS = 60_000
const MAX_CLIENT_CACHE = 40

interface CachedList {
  at: number
  result: RepositoryReferenceSearchResult
}

const recentCache = new Map<string, CachedList>()

function repoCacheKey(hostId: string | null, repo: GitHubRepository): string {
  return `${hostId ?? ''}\0${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`
}

function readFreshRecent(key: string): RepositoryReferenceSearchResult | null {
  const entry = recentCache.get(key)
  if (!entry) return null
  if (Date.now() - entry.at >= CLIENT_CACHE_MS) {
    recentCache.delete(key)
    return null
  }
  return entry.result
}

function writeRecent(key: string, result: RepositoryReferenceSearchResult): void {
  if (result.kind !== 'ok') return
  recentCache.delete(key)
  recentCache.set(key, { at: Date.now(), result })
  while (recentCache.size > MAX_CLIENT_CACHE) {
    const oldest = recentCache.keys().next().value
    if (oldest === undefined) break
    recentCache.delete(oldest)
  }
}

/** Clears the in-memory recent-references cache; used by unit tests. */
export function clearGitHubRefPickerCache(): void {
  recentCache.clear()
}

export interface GitHubRefPickerState {
  /** Primary repository when a single repository is active (kept for backward compatibility). */
  repo: GitHubRepository | null
  /** All deduplicated GitHub repositories searched by this picker. */
  repos: readonly GitHubRepository[]
  /** The GitHub repository for the current session's `cwd`, or null when outside a GitHub repo. */
  currentRepo: GitHubRepository | null
  rows: GitHubRefRow[]
  /** True while the initial repository list is still loading and no items are available yet. */
  loading: boolean
  /** True while a remote search for the current non-empty query is in flight. */
  searching: boolean
  /** Set when every repository failed (e.g. `gh` missing, signed out, timed out, or failed). */
  unavailable: RepositoryReferenceUnavailableReason | null
  /** True when at least one repository succeeded and at least one other repository failed. */
  partialFailure: boolean
  /** True when the user has typed a non-empty filter query after `#`. */
  hasQuery: boolean
}

const IDLE: GitHubRefPickerState = {
  repo: null,
  repos: [],
  currentRepo: null,
  rows: [],
  loading: false,
  searching: false,
  unavailable: null,
  partialFailure: false,
  hasQuery: false,
}

function isSingleRepo(
  input: GitHubRepository | readonly GitHubRepository[] | null,
): input is GitHubRepository {
  return input !== null && !Array.isArray(input) && 'owner' in input && 'repo' in input
}

function normalizeRepos(
  input: GitHubRepository | readonly GitHubRepository[] | null,
): GitHubRepository[] {
  if (!input) return []
  const list: readonly GitHubRepository[] = isSingleRepo(input) ? [input] : input
  const out: GitHubRepository[] = []
  const seen = new Set<string>()
  for (const repo of list) {
    const key = `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(repo)
  }
  return out
}

/**
 * Loads recent issues/PRs and runs debounced remote searches across one or more GitHub
 * repositories for the active `#` picker. Drops stale responses when the query or repo set changes.
 */
export function useGitHubRefPicker(
  hostId: string | null,
  repoOrRepos: GitHubRepository | readonly GitHubRepository[] | null,
  query: string | null,
  explicitCurrentRepo?: GitHubRepository | null,
): GitHubRefPickerState {
  const repos = useMemo(() => normalizeRepos(repoOrRepos), [repoOrRepos])
  const currentRepo: GitHubRepository | null =
    explicitCurrentRepo !== undefined
      ? explicitCurrentRepo
      : isSingleRepo(repoOrRepos)
        ? repoOrRepos
        : (repos[0] ?? null)
  const active = repos.length > 0 && query !== null
  const groupKey = useMemo(
    () => (active ? repos.map((r) => repoCacheKey(hostId, r)).join('\n') : ''),
    [active, hostId, repos],
  )

  const [recentState, setRecentState] = useState<{
    groupKey: string
    results: RepositoryReferenceSearchResult[] | null
  }>({ groupKey: '', results: null })
  const [searchState, setSearchState] = useState<{
    groupKey: string
    query: string
    results: RepositoryReferenceSearchResult[] | null
  }>({ groupKey: '', query: '', results: null })
  const requestSeq = useRef(0)

  const cachedRecents = useMemo(() => {
    if (!active) return null
    const list: RepositoryReferenceSearchResult[] = []
    for (const repo of repos) {
      const hit = readFreshRecent(repoCacheKey(hostId, repo))
      if (!hit) return null
      list.push(hit)
    }
    return list
  }, [active, hostId, repos])

  // Fetch recent issues & PRs in parallel for every repository not yet in the client cache.
  useEffect(() => {
    if (!active || cachedRecents !== null) return
    let cancelled = false
    void Promise.all(
      repos.map((repo) => {
        const key = repoCacheKey(hostId, repo)
        const cached = readFreshRecent(key)
        if (cached) return Promise.resolve(cached)
        return hostAt(hostId, 'git.searchReferences', {
          owner: repo.owner,
          repo: repo.repo,
          query: '',
        })
          .then(
            (result): RepositoryReferenceSearchResult => result,
            (): RepositoryReferenceSearchResult => ({ kind: 'unavailable', reason: 'failed' }),
          )
          .then((result) => {
            writeRecent(key, result)
            return result
          })
      }),
    ).then((results) => {
      if (cancelled) return
      setRecentState({ groupKey, results })
    })
    return () => {
      cancelled = true
    }
  }, [active, cachedRecents, groupKey, hostId, repos])

  const trimmed = query?.trim() ?? ''
  const recentResults =
    cachedRecents ?? (recentState.groupKey === groupKey ? recentState.results : null)
  const ghBlocked =
    recentResults !== null &&
    recentResults.length > 0 &&
    recentResults.every(
      (result) =>
        result.kind === 'unavailable' &&
        (result.reason === 'gh-missing' || result.reason === 'gh-signed-out'),
    )

  // Debounced parallel remote search whenever the user types a non-empty number or title filter.
  useEffect(() => {
    if (!active || !trimmed || ghBlocked) return
    let cancelled = false
    const seq = ++requestSeq.current
    const timer = window.setTimeout(() => {
      void Promise.all(
        repos.map((repo) =>
          hostAt(hostId, 'git.searchReferences', {
            owner: repo.owner,
            repo: repo.repo,
            query: trimmed,
          }).then(
            (result): RepositoryReferenceSearchResult => result,
            (): RepositoryReferenceSearchResult => ({ kind: 'unavailable', reason: 'failed' }),
          ),
        ),
      ).then((results) => {
        if (cancelled || requestSeq.current !== seq) return
        setSearchState({ groupKey, query: trimmed, results })
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [active, ghBlocked, groupKey, hostId, repos, trimmed])

  return useMemo<GitHubRefPickerState>(() => {
    if (!active || repos.length === 0) return IDLE
    const remoteResults =
      trimmed !== '' && searchState.groupKey === groupKey && searchState.query === trimmed
        ? searchState.results
        : null
    const combined: RepositoryReferenceSearchResult[] = []
    if (remoteResults) combined.push(...remoteResults)
    if (recentResults) combined.push(...recentResults)

    const merged = mergeMultiRepoReferenceResults(combined, trimmed)
    const recentMerged = recentResults
      ? mergeMultiRepoReferenceResults(recentResults, trimmed)
      : null
    const remoteMerged = remoteResults
      ? mergeMultiRepoReferenceResults(remoteResults, trimmed)
      : null

    const unavailable =
      recentMerged?.unavailable ??
      (remoteMerged?.unavailable && merged.rows.length === 0 ? remoteMerged.unavailable : null)
    const partialFailure =
      (remoteMerged?.partialFailure ?? false) || (recentMerged?.partialFailure ?? false)
    const loading = recentResults === null && merged.rows.length === 0
    const searching = !ghBlocked && trimmed !== '' && remoteResults === null

    return {
      repo: repos[0] ?? null,
      repos,
      currentRepo,
      rows: merged.rows,
      loading,
      searching,
      unavailable,
      partialFailure,
      hasQuery: trimmed !== '',
    }
  }, [active, currentRepo, ghBlocked, groupKey, recentResults, repos, searchState, trimmed])
}
