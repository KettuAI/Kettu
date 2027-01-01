// Cached GitHub reference lookups (pull requests, issues, stacks, search, avatars) and watchers.

import { homedir } from 'node:os'
import {
  GITHUB_ISSUE_URL,
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  GITHUB_STACK_URL,
  githubIssueUrl,
  githubReferenceOf,
  isExactReferenceNumber,
  isRepositoryName,
  type GitTools,
  type IssueLookup,
  type PullRequest,
  type PullRequestStackLookup,
  type PullRequestState,
  type ReferenceErrorKind,
  type ReferenceLookup,
  type RepositoryReferenceSearchResult,
} from '@shared/git'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { BranchPullRequest, ReferenceSearchOptions } from './api'
import type { Exec } from './exec'
import {
  searchRepositoryReferences,
  viewAvatarUrl,
  viewIssueByUrl,
  viewPullRequestByUrl,
  viewPullRequestStackByUrl,
} from './gh'
import { findReferenceNumber } from './reference-number'
import { createReferenceWatcher, REFERENCE_REFRESH_MS } from './references'

// Marks the cache key of an exact number lookup.
const EXACT_KEY = 'exact\0'

export type KnownPullRequest = { state: PullRequestState; failing: boolean }

export function isLivePullRequest(pr: PullRequest): boolean {
  return pr.state === 'open' || pr.state === 'draft'
}

/** Max concurrent background reads from synchronous knownPullRequest lookups to avoid gh storms. */
const MAX_KNOWN_PR_BACKGROUND_LOADS = 2
const PULL_REQUEST_CACHE_MS = 5 * 60_000
const PULL_REQUEST_CACHE_SIZE = 200
const REFERENCE_SEARCH_CACHE_MS = 5 * 60_000
const REFERENCE_SEARCH_FAILURE_CACHE_MS = 10_000
const REFERENCE_SEARCH_CACHE_SIZE = 100
const AVATAR_URL_CACHE_SIZE = 200
const UNREADABLE_RETRY_MS = 10 * 60_000
/** How often the rows have an open pull request read again while nobody sees them. */
const UNSEEN_REFRESH_MS = 15 * 60_000

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function trimCache(cache: Map<string, unknown>): void {
  while (cache.size > PULL_REQUEST_CACHE_SIZE) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export interface ProjectPullRequestSnapshot {
  lastPollAt: number
  current: PullRequest | null
  branchPullRequests: ReadonlyMap<string, BranchPullRequest>
}

export interface ReferenceStoreDeps {
  exec: Exec
  now: () => number
  isDisposed: () => boolean
  isResting: (subscriberId: string) => boolean
  /** Whether every window and device rests, so nobody sees the rows of the sessions. */
  isUnseen: () => boolean
  track: <T>(promise: Promise<T>) => Promise<T>
  getTools: (fresh?: boolean) => Promise<GitTools>
  currentTools: () => GitTools | null
  markGhMissing: () => void
  markGhSignedOut: () => void
  invalidateTransientTools: () => void
  emitReferenceChanged: (url: string, lookup: ReferenceLookup) => void
  syncWatchedPullRequestStates: (nextPr: PullRequest) => void
  knownProjectPullRequests: () => Iterable<ProjectPullRequestSnapshot>
}

export interface ReferenceStore {
  recordPullRequest: (nextPr: PullRequest, options?: { syncWatched?: boolean }) => void
  cachedPullRequest: (url: string) => PullRequest | null
  cachedPullRequestForUrl: (url: string) => PullRequest | undefined
  syncBranchPullRequests: (map: ReadonlyMap<string, BranchPullRequest>) => void
  pullRequest: (url: string, fresh?: boolean) => Promise<PullRequest>
  issue: (url: string, fresh?: boolean) => Promise<IssueLookup>
  stack: (url: string, fresh?: boolean) => Promise<PullRequestStackLookup>
  searchReferences: (
    owner: string,
    repo: string,
    query: string,
    options?: ReferenceSearchOptions,
  ) => Promise<RepositoryReferenceSearchResult>
  knownPullRequest: (url: string) => KnownPullRequest | null
  avatarUrl: (login: string) => Promise<string | null>
  watchReferences: (
    subscriberId: string,
    urls: readonly string[],
    boardUrls?: readonly string[],
    options?: { refresh?: boolean },
  ) => void
  referenceWatchers: (url: string) => string[]
  release: (subscriberId: string) => void
  resume: (subscriberId: string) => void
  refreshLive: (urls?: readonly string[]) => void
  clearGhUnavailableCaches: () => void
  stop: () => void
}

export function createReferenceStore(deps: ReferenceStoreDeps): ReferenceStore {
  const { exec, now, isDisposed, track, getTools } = deps

  const pullRequestCache = new Map<string, { at: number; value: PullRequest }>()
  const pullRequestLoads = new Map<string, Promise<PullRequest>>()
  const issueCache = new Map<string, { at: number; value: IssueLookup }>()
  const issueLoads = new Map<string, Promise<IssueLookup>>()
  const stackCache = new Map<string, { at: number; value: PullRequestStackLookup }>()
  const stackLoads = new Map<string, Promise<PullRequestStackLookup>>()
  const referenceSearchCache = new Map<
    string,
    { at: number; value: RepositoryReferenceSearchResult }
  >()
  const referenceSearchLoads = new Map<string, Promise<RepositoryReferenceSearchResult>>()
  // Session rows' pull requests gh could not read, so a row does not ask again on every render.
  const unreadablePullRequests = new Map<string, number>()
  // Kept for the run: an avatar URL changes only when its user uploads a new picture.
  const avatarUrls = new Map<string, string | null>()
  const avatarUrlLoads = new Map<string, Promise<string | null>>()

  const references = createReferenceWatcher({
    now,
    cached(url) {
      if (GITHUB_PULL_REQUEST_URL.test(url)) {
        const entry = pullRequestCache.get(url)
        return (
          entry && {
            at: entry.at,
            live: isLivePullRequest(entry.value),
            pending: entry.value.checks.state === 'pending',
          }
        )
      }
      if (GITHUB_STACK_URL.test(url)) {
        const entry = stackCache.get(url)
        if (!entry) return undefined
        return {
          at: entry.at,
          live: entry.value.kind === 'stack' && entry.value.stack.state === 'open',
        }
      }
      const entry = issueCache.get(url)
      if (!entry) return undefined
      const found = entry.value
      return {
        at: entry.at,
        live:
          found.kind === 'pull'
            ? isLivePullRequest(found.pullRequest)
            : found.issue.state === 'open',
        pending: found.kind === 'pull' ? found.pullRequest.checks.state === 'pending' : false,
      }
    },
    read: (url, fresh = false) =>
      GITHUB_PULL_REQUEST_URL.test(url)
        ? pullRequest(url, fresh)
        : GITHUB_STACK_URL.test(url)
          ? stack(url, fresh)
          : issue(url, fresh),
    isResting: deps.isResting,
  })

  function recordPullRequest(nextPr: PullRequest, options?: { syncWatched?: boolean }): void {
    const ts = now()
    const previousPr = pullRequestCache.get(nextPr.url)?.value
    pullRequestCache.set(nextPr.url, { at: ts, value: nextPr })
    trimCache(pullRequestCache)
    const prChanged = !previousPr || !sameJson(previousPr, nextPr)
    if (prChanged) {
      deps.emitReferenceChanged(nextPr.url, { kind: 'pull', pullRequest: nextPr })
    }
    // Keep `/issues/<n>` aliases (used by markdown `#123` links) and their watchers in sync with PR updates.
    if (nextPr.provider !== 'gitlab') {
      const issueUrl = githubIssueUrl(nextPr.owner, nextPr.repo, nextPr.number)
      const existingIssue = issueCache.get(issueUrl)
      if (existingIssue || references.watchers(issueUrl).length > 0) {
        const issueLookup: IssueLookup = { kind: 'pull', pullRequest: nextPr }
        issueCache.set(issueUrl, { at: ts, value: issueLookup })
        trimCache(issueCache)
        if (!existingIssue || !sameJson(existingIssue.value, issueLookup)) {
          deps.emitReferenceChanged(issueUrl, issueLookup)
        }
      }
    }
    if (prChanged && options?.syncWatched !== false) {
      deps.syncWatchedPullRequestStates(nextPr)
    }
  }

  function throwReferenceFailure(kind: ReferenceErrorKind, message: string, url: string): never {
    if (kind === 'gh-missing') {
      deps.markGhMissing()
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    if (kind === 'gh-signed-out') {
      deps.markGhSignedOut()
      throw new HostError('auth_required', t('git.ghSignedOut'), { reason: 'gh-signed-out' })
    }
    if (kind === 'not-found') {
      const ref = githubReferenceOf(url)
      const text = ref ? t('git.referenceNotFound', { number: String(ref.number) }) : message
      throw new HostError('not_found', text, { reason: 'not-found' })
    }
    if (kind === 'network') {
      throw new HostError('unavailable', message, { reason: 'network' })
    }
    throw new HostError('git_error', message, { reason: 'unreadable' })
  }

  async function loadPullRequest(url: string, fresh = false): Promise<PullRequest> {
    const tools = await getTools(fresh)
    if (tools.gh.state === 'not-installed') {
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    if (tools.gh.state === 'signed-out') {
      throw new HostError('auth_required', t('git.ghSignedOut'), { reason: 'gh-signed-out' })
    }
    const outcome = await viewPullRequestByUrl(exec, url, homedir())
    if (!outcome.ok) throwReferenceFailure(outcome.kind, outcome.message, url)
    recordPullRequest(outcome.value)
    return outcome.value
  }

  async function loadIssue(url: string, fresh = false): Promise<IssueLookup> {
    const tools = await getTools(fresh)
    if (tools.gh.state === 'not-installed') {
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    if (tools.gh.state === 'signed-out') {
      throw new HostError('auth_required', t('git.ghSignedOut'), { reason: 'gh-signed-out' })
    }
    const existing = issueCache.get(url)
    const refreshPull = fresh || existing !== undefined
    // Once GitHub identifies an issue number as a PR, re-reads can query the PR directly.
    if (existing?.value.kind === 'pull') {
      const pr = await pullRequest(existing.value.pullRequest.url, refreshPull)
      const value: IssueLookup = { kind: 'pull', pullRequest: pr }
      const previous = issueCache.get(url)?.value
      issueCache.set(url, { at: now(), value })
      trimCache(issueCache)
      if (!previous || !sameJson(previous, value)) deps.emitReferenceChanged(url, value)
      return value
    }
    // A transferred issue is read again where it lives now, without looking up the move each time.
    const outcome = await viewIssueByUrl(exec, existing?.value.issue.url ?? url, homedir())
    if (!outcome.ok) throwReferenceFailure(outcome.kind, outcome.message, url)
    const value: IssueLookup =
      'pullRequestUrl' in outcome.value
        ? {
            kind: 'pull',
            pullRequest: await pullRequest(outcome.value.pullRequestUrl, refreshPull),
          }
        : { kind: 'issue', issue: outcome.value }
    const previous = issueCache.get(url)?.value
    issueCache.set(url, { at: now(), value })
    trimCache(issueCache)
    if (!previous || !sameJson(previous, value)) deps.emitReferenceChanged(url, value)
    return value
  }

  async function loadStack(url: string, fresh = false): Promise<PullRequestStackLookup> {
    const tools = await getTools(fresh)
    let value: PullRequestStackLookup
    if (tools.gh.state === 'not-installed') {
      value = { kind: 'unavailable', reason: 'gh-missing' }
    } else if (tools.gh.state === 'signed-out') {
      value = { kind: 'unavailable', reason: 'gh-signed-out' }
    } else {
      value = await viewPullRequestStackByUrl(exec, url, homedir())
      if (value.kind === 'unavailable' && value.reason === 'gh-signed-out') {
        deps.invalidateTransientTools()
      }
    }
    const previous = stackCache.get(url)?.value
    stackCache.set(url, { at: now(), value })
    trimCache(stackCache)
    if (!previous || !sameJson(previous, value)) deps.emitReferenceChanged(url, value)
    return value
  }

  async function loadReferenceSearch(
    key: string,
    owner: string,
    repo: string,
    query: string,
    exact: boolean,
    fresh: boolean,
  ): Promise<RepositoryReferenceSearchResult> {
    const tools = await getTools(fresh)
    let value: RepositoryReferenceSearchResult
    if (tools.gh.state === 'not-installed') {
      value = { kind: 'unavailable', reason: 'gh-missing' }
    } else if (tools.gh.state === 'signed-out') {
      value = { kind: 'unavailable', reason: 'gh-signed-out' }
    } else {
      value = exact
        ? await findReferenceNumber(exec, owner, repo, query, homedir())
        : await searchRepositoryReferences(exec, owner, repo, query, homedir())
      if (value.kind === 'unavailable' && value.reason === 'gh-signed-out') {
        deps.invalidateTransientTools()
      }
    }
    referenceSearchCache.delete(key)
    referenceSearchCache.set(key, { at: now(), value })
    while (referenceSearchCache.size > REFERENCE_SEARCH_CACHE_SIZE) {
      const oldest = referenceSearchCache.keys().next().value
      if (oldest === undefined) break
      referenceSearchCache.delete(oldest)
    }
    return value
  }

  async function loadAvatarUrl(login: string): Promise<string | null> {
    const tools = await getTools()
    if (tools.gh.state === 'not-installed') throw new Error(t('git.ghMissing'))
    if (tools.gh.state === 'signed-out') throw new Error(t('git.ghSignedOut'))
    const outcome = await viewAvatarUrl(exec, login, homedir())
    if (!outcome.ok) throw new Error(outcome.message)
    avatarUrls.set(login, outcome.value)
    while (avatarUrls.size > AVATAR_URL_CACHE_SIZE) {
      const oldest = avatarUrls.keys().next().value
      if (oldest === undefined) break
      avatarUrls.delete(oldest)
    }
    return outcome.value
  }

  async function pullRequest(url: string, fresh = false): Promise<PullRequest> {
    if (isDisposed()) throw new Error('The git service is disposed')
    if (!GITHUB_PULL_REQUEST_URL.test(url)) throw new Error('Not a GitHub pull request URL')
    const cached = pullRequestCache.get(url)
    if (!fresh && cached && now() - cached.at < PULL_REQUEST_CACHE_MS) return cached.value
    let load = pullRequestLoads.get(url)
    if (!load) {
      load = track(loadPullRequest(url, fresh)).finally(() => pullRequestLoads.delete(url))
      pullRequestLoads.set(url, load)
    }
    return load
  }

  async function issue(url: string, fresh = false): Promise<IssueLookup> {
    if (isDisposed()) throw new Error('The git service is disposed')
    if (!GITHUB_ISSUE_URL.test(url)) throw new Error('Not a GitHub issue URL')
    const cached = issueCache.get(url)
    if (!fresh && cached && now() - cached.at < PULL_REQUEST_CACHE_MS) return cached.value
    let load = issueLoads.get(url)
    if (!load) {
      load = track(loadIssue(url, fresh)).finally(() => issueLoads.delete(url))
      issueLoads.set(url, load)
    }
    return load
  }

  async function stack(url: string, fresh = false): Promise<PullRequestStackLookup> {
    if (isDisposed()) throw new Error('The git service is disposed')
    if (githubReferenceOf(url)?.kind !== 'stack') {
      throw new Error('Not a GitHub pull request stack URL')
    }
    const cached = stackCache.get(url)
    if (cached && !fresh) {
      // Repositories without Stacks or without access are cached longer so hover never spams gh.
      const ttl =
        cached.value.kind === 'unavailable' &&
        (cached.value.reason === 'not-found' || cached.value.reason === 'forbidden')
          ? UNREADABLE_RETRY_MS
          : PULL_REQUEST_CACHE_MS
      if (now() - cached.at < ttl) return cached.value
    }
    let load = stackLoads.get(url)
    if (!load) {
      load = track(loadStack(url, fresh)).finally(() => stackLoads.delete(url))
      stackLoads.set(url, load)
    }
    return load
  }

  async function searchReferences(
    owner: string,
    repo: string,
    query: string,
    { exact = false, fresh = false }: ReferenceSearchOptions = {},
  ): Promise<RepositoryReferenceSearchResult> {
    if (isDisposed()) throw new Error('The git service is disposed')
    if (!GITHUB_LOGIN.test(owner) || !isRepositoryName(repo)) {
      throw new Error('Not a GitHub repository')
    }
    const normalized = query.trim().slice(0, 100)
    if (exact && !isExactReferenceNumber(normalized)) throw new Error('Not a reference number')
    // An exact lookup answers another question than a search of the same text, so each has its own.
    const key = `${exact ? EXACT_KEY : ''}${owner.toLowerCase()}/${repo.toLowerCase()}\0${normalized.toLowerCase()}`
    const cached = fresh ? undefined : referenceSearchCache.get(key)
    if (cached) {
      const ttl =
        cached.value.kind === 'ok'
          ? REFERENCE_SEARCH_CACHE_MS
          : cached.value.reason === 'gh-missing' || cached.value.reason === 'gh-signed-out'
            ? REFERENCE_SEARCH_CACHE_MS
            : REFERENCE_SEARCH_FAILURE_CACHE_MS
      if (now() - cached.at < ttl) return cached.value
    }
    let load = referenceSearchLoads.get(key)
    if (!load) {
      load = track(loadReferenceSearch(key, owner, repo, normalized, exact, fresh)).finally(() =>
        referenceSearchLoads.delete(key),
      )
      referenceSearchLoads.set(key, load)
    }
    return load
  }

  function knownPullRequest(url: string): KnownPullRequest | null {
    const of = (pr: PullRequest): KnownPullRequest => ({
      state: pr.state,
      failing: isLivePullRequest(pr) && pr.checks.state === 'failing',
    })
    let best: { at: number; known: KnownPullRequest } | null = null
    const consider = (at: number, known: KnownPullRequest): void => {
      if (best === null || at > best.at) {
        best = { at, known }
      }
    }
    const states = [...deps.knownProjectPullRequests()]
    for (const state of states) {
      if (state.current?.url === url) consider(state.lastPollAt, of(state.current))
    }
    const cached = pullRequestCache.get(url)
    if (cached) consider(cached.at, of(cached.value))
    for (const state of states) {
      for (const pr of state.branchPullRequests.values()) {
        if (pr.url === url) {
          consider(state.lastPollAt, { state: pr.state, failing: pr.failing })
        }
      }
    }
    const newest = best as { at: number; known: KnownPullRequest } | null
    const stale =
      newest !== null &&
      (newest.known.state === 'open' || newest.known.state === 'draft') &&
      now() - newest.at >= (deps.isUnseen() ? UNSEEN_REFRESH_MS : REFERENCE_REFRESH_MS)
    if (newest !== null && !stale) return newest.known
    const missed = unreadablePullRequests.get(url)
    const tools = deps.currentTools()
    if (
      !isDisposed() &&
      GITHUB_PULL_REQUEST_URL.test(url) &&
      tools?.gh.state !== 'not-installed' &&
      tools?.gh.state !== 'signed-out' &&
      pullRequestLoads.size < MAX_KNOWN_PR_BACKGROUND_LOADS &&
      !pullRequestLoads.has(url) &&
      (missed === undefined || now() - missed >= UNREADABLE_RETRY_MS)
    ) {
      pullRequest(url).then(
        () => unreadablePullRequests.delete(url),
        () => unreadablePullRequests.set(url, now()),
      )
    }
    return newest?.known ?? null
  }

  async function avatarUrl(login: string): Promise<string | null> {
    if (isDisposed()) throw new Error('The git service is disposed')
    if (!GITHUB_LOGIN.test(login)) throw new Error('Not a GitHub login')
    if (avatarUrls.has(login)) return avatarUrls.get(login) ?? null
    let load = avatarUrlLoads.get(login)
    if (!load) {
      load = track(loadAvatarUrl(login)).finally(() => avatarUrlLoads.delete(login))
      avatarUrlLoads.set(login, load)
    }
    return load
  }

  function syncBranchPullRequests(map: ReadonlyMap<string, BranchPullRequest>): void {
    const changedWatched: string[] = []
    for (const branchPr of map.values()) {
      const ref = githubReferenceOf(branchPr.url)
      const issueUrl = ref ? githubIssueUrl(ref.owner, ref.repo, ref.number) : null
      const cachedPr =
        pullRequestCache.get(branchPr.url)?.value ??
        (issueUrl && issueCache.get(issueUrl)?.value.kind === 'pull'
          ? (issueCache.get(issueUrl)!.value as { kind: 'pull'; pullRequest: PullRequest })
              .pullRequest
          : undefined)
      if (!cachedPr) continue
      const stale =
        cachedPr.state !== branchPr.state ||
        (isLivePullRequest(cachedPr) && (cachedPr.checks.state === 'failing') !== branchPr.failing)
      if (!stale) continue
      if (references.watchers(branchPr.url).length > 0) changedWatched.push(branchPr.url)
      if (issueUrl && references.watchers(issueUrl).length > 0) changedWatched.push(issueUrl)
    }
    if (changedWatched.length > 0) references.refreshLive(changedWatched)
  }

  return {
    recordPullRequest,
    cachedPullRequest(url) {
      if (isDisposed() || !GITHUB_PULL_REQUEST_URL.test(url)) return null
      return pullRequestCache.get(url)?.value ?? null
    },
    cachedPullRequestForUrl: (url) => pullRequestCache.get(url)?.value,
    syncBranchPullRequests,
    pullRequest,
    issue,
    stack,
    searchReferences,
    knownPullRequest,
    avatarUrl,
    watchReferences(subscriberId, urls, boardUrls = [], options) {
      if (isDisposed()) return
      const filterUrls = (list: readonly string[]) =>
        list.filter(
          (url) =>
            GITHUB_PULL_REQUEST_URL.test(url) ||
            GITHUB_ISSUE_URL.test(url) ||
            GITHUB_STACK_URL.test(url),
        )
      references.watch(subscriberId, filterUrls(urls), filterUrls(boardUrls), options)
    },
    referenceWatchers: references.watchers,
    release: references.release,
    resume: references.resume,
    refreshLive: references.refreshLive,
    clearGhUnavailableCaches() {
      for (const [url, entry] of stackCache) {
        if (
          entry.value.kind === 'unavailable' &&
          (entry.value.reason === 'gh-missing' || entry.value.reason === 'gh-signed-out')
        ) {
          stackCache.delete(url)
        }
      }
      for (const [key, entry] of referenceSearchCache) {
        // What an exact lookup found depends on which repositories the account can see.
        if (key.startsWith(EXACT_KEY)) {
          referenceSearchCache.delete(key)
          continue
        }
        if (
          entry.value.kind === 'unavailable' &&
          (entry.value.reason === 'gh-missing' || entry.value.reason === 'gh-signed-out')
        ) {
          referenceSearchCache.delete(key)
        }
      }
    },
    stop: references.stop,
  }
}
