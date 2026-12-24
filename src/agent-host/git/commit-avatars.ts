// Bounded, cached GitHub commit-author avatar lookup via the user's own `gh`.
// Privacy rule: commit e-mail addresses are never written to logs and never sent to third parties.

import {
  GENUINE_GH_AUTH_FAILURE,
  GITHUB_LOGIN,
  isRepositoryName,
  type CommitAuthorAvatarLookupEntry,
} from '@shared/git'
import { GH_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import type { GithubRepo } from './parse'

const GITHUB_AVATAR_HOST = 'avatars.githubusercontent.com'
const GITHUB_NOREPLY_DOMAIN = '@users.noreply.github.com'
const SHA1_OID_RE = /^[0-9a-f]{40}$/i

const RATE_LIMIT_RE =
  /\bHTTP 429\b|rate limit|secondary rate limit|abuse detection|API rate limit|RESOURCE_LIMITS_EXCEEDED|RATE_LIMITED/i
const AUTH_ERROR_RE =
  /\bHTTP 401\b|not logged into|authentication failed|bad credentials|gh auth login|UNAUTHORIZED/i
const REFUSAL_RE = /\bHTTP 403\b|\bHTTP 404\b|forbidden|resource not accessible|saml enforcement/i

export const COMMIT_AVATAR_MAX_CONCURRENT = 3
export const COMMIT_AVATAR_BATCH_SIZE = 5
export const COMMIT_AVATAR_EMAIL_CACHE_SIZE = 2_000
export const COMMIT_AVATAR_MISSING_OID_CACHE_SIZE = 500
export const COMMIT_AVATAR_RATE_LIMIT_BACKOFF_MS = 10 * 60_000
export const COMMIT_AVATAR_REFUSAL_BACKOFF_MS = 10 * 60_000
export const COMMIT_AVATAR_AUTH_BACKOFF_MS = 5 * 60_000
export const COMMIT_AVATAR_MISSING_OID_TTL_MS = 5 * 60_000
const REPO_REFUSAL_CACHE_SIZE = 200

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validGithubAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const url = URL.parse(raw.trim())
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.host !== GITHUB_AVATAR_HOST ||
    url.username ||
    url.password
  ) {
    return null
  }
  return url.href
}

/**
 * Builds `gh api graphql` arguments for looking up the GitHub author and co-author avatars of
 * up to `COMMIT_AVATAR_BATCH_SIZE` commits in one repository. Only commit OIDs and `owner/repo`
 * are sent to GitHub; e-mails are matched locally against the response.
 */
export function commitAuthorAvatarsArgs(
  owner: string,
  repo: string,
  oids: readonly string[],
): string[] {
  if (!GITHUB_LOGIN.test(owner) || !isRepositoryName(repo)) {
    throw new Error('Not a GitHub repository')
  }
  if (oids.length === 0 || oids.length > COMMIT_AVATAR_BATCH_SIZE) {
    throw new Error('Invalid commit batch size')
  }
  const varDecls = ['$owner: String!', '$repo: String!']
  const fields: string[] = []
  const args = ['api', 'graphql', '--hostname', 'github.com']
  const varArgs: string[] = ['-f', `owner=${owner}`, '-f', `repo=${repo}`]

  for (let i = 0; i < oids.length; i++) {
    const oid = oids[i]!
    if (!SHA1_OID_RE.test(oid)) throw new Error('Invalid commit OID')
    varDecls.push(`$o${i}: GitObjectID!`)
    fields.push(
      `c${i}: object(oid: $o${i}) { ... on Commit { authors(first: 20) { nodes { email user { avatarUrl(size: 64) } } } } }`,
    )
    varArgs.push('-f', `o${i}=${oid.toLowerCase()}`)
  }

  const query = `query(${varDecls.join(', ')}) { repository(owner: $owner, name: $repo) { ${fields.join(' ')} } }`
  return [...args, '-f', `query=${query}`, ...varArgs]
}

export type CommitAuthorBatchOutcome =
  | {
      kind: 'ok'
      /** Normalized lowercase e-mail -> validated GitHub avatar URL, or null when unlinked. */
      byEmail: Map<string, string | null>
      /** Commit OIDs found on GitHub (so unmatched requested e-mails on them can be negative-cached). */
      foundOids: Set<string>
      /** Commit OIDs absent on GitHub (e.g. unpushed local commits; never poison e-mail cache). */
      missingOids: Set<string>
    }
  | { kind: 'auth-error' }
  | { kind: 'rate-limited' }
  | { kind: 'refused' }
  | { kind: 'transient' }

function classifyGraphQlErrors(errors: unknown): 'auth-error' | 'rate-limited' | 'refused' | null {
  if (!Array.isArray(errors) || errors.length === 0) return null
  let sawRefusal = false
  for (const entry of errors) {
    if (!isObject(entry)) continue
    const type = typeof entry.type === 'string' ? entry.type.toUpperCase() : ''
    const message = typeof entry.message === 'string' ? entry.message : ''
    if (
      type === 'RATE_LIMITED' ||
      type === 'RESOURCE_LIMITS_EXCEEDED' ||
      RATE_LIMIT_RE.test(message)
    ) {
      return 'rate-limited'
    }
    if (type === 'UNAUTHORIZED' || GENUINE_GH_AUTH_FAILURE.test(message)) {
      return 'auth-error'
    }
    if (
      type === 'FORBIDDEN' ||
      REFUSAL_RE.test(message) ||
      (type === 'NOT_FOUND' &&
        Array.isArray(entry.path) &&
        entry.path.length === 1 &&
        entry.path[0] === 'repository')
    ) {
      sawRefusal = true
    }
  }
  return sawRefusal ? 'refused' : null
}

/** Parses the JSON response of `commitAuthorAvatarsArgs` into validated per-email avatar URLs. */
export function mapCommitAuthorAvatars(
  raw: unknown,
  oids: readonly string[],
): CommitAuthorBatchOutcome {
  if (!isObject(raw)) return { kind: 'transient' }
  const errorKind = classifyGraphQlErrors(raw.errors)
  if (errorKind !== null) return { kind: errorKind }

  const data = isObject(raw.data) ? raw.data : null
  if (!data || !('repository' in data)) return { kind: 'transient' }
  const repository = data.repository
  if (repository === null) return { kind: 'refused' }
  if (!isObject(repository)) return { kind: 'transient' }

  const byEmail = new Map<string, string | null>()
  const foundOids = new Set<string>()
  const missingOids = new Set<string>()

  for (let i = 0; i < oids.length; i++) {
    const oid = oids[i]!.toLowerCase()
    const node = repository[`c${i}`]
    if (!isObject(node) || !isObject(node.authors) || !Array.isArray(node.authors.nodes)) {
      missingOids.add(oid)
      continue
    }
    foundOids.add(oid)
    for (const actor of node.authors.nodes) {
      if (!isObject(actor) || typeof actor.email !== 'string') continue
      const email = actor.email.trim().toLowerCase()
      if (!email) continue
      const avatarUrl = isObject(actor.user) ? validGithubAvatarUrl(actor.user.avatarUrl) : null
      // Prefer a non-null avatar URL if the same email appears multiple times in one batch.
      if (avatarUrl !== null || !byEmail.has(email)) {
        byEmail.set(email, avatarUrl)
      }
    }
  }

  return { kind: 'ok', byEmail, foundOids, missingOids }
}

function classifyExecFailure(
  result: ExecResult,
): 'auth-error' | 'rate-limited' | 'refused' | 'transient' {
  if (result.failure === 'not-found') return 'auth-error'
  if (result.failure === 'timeout') return 'transient'
  const trimmed = result.stdout.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isObject(parsed)) {
        const graphQlKind = classifyGraphQlErrors(parsed.errors)
        if (graphQlKind !== null) return graphQlKind
      }
    } catch {
      // Fall through to text classification.
    }
  }
  const detail = `${result.stderr}\n${result.stdout}\n${result.message}`
  if (RATE_LIMIT_RE.test(detail)) return 'rate-limited'
  if (AUTH_ERROR_RE.test(detail)) return 'auth-error'
  if (REFUSAL_RE.test(detail)) return 'refused'
  return 'transient'
}

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  if (!cache.has(key)) return undefined
  const value = cache.get(key) as V
  cache.delete(key)
  cache.set(key, value)
  return value
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export interface CommitAuthorAvatarResolverOptions {
  exec: Exec
  /** Returns true only when `gh` is installed and signed in; never throws. */
  ghReady: () => Promise<boolean>
  now?: () => number
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
  maxConcurrent?: number
  batchSize?: number
  rateLimitBackoffMs?: number
  refusalBackoffMs?: number
  authBackoffMs?: number
  missingOidTtlMs?: number
  maxEmailCache?: number
}

export interface CommitAuthorAvatarResolver {
  lookup(
    repo: GithubRepo,
    cwd: string,
    entries: readonly CommitAuthorAvatarLookupEntry[],
  ): Promise<Record<string, string | null>>
  resetAuth(): void
}

/**
 * Resolves non-noreply commit author/co-author e-mails to GitHub avatar URLs via the user's `gh`:
 * - Cached once per normalized e-mail in a bounded LRU.
 * - Coalesces concurrent lookups for the same e-mail.
 * - Batches commits into small GraphQL queries with a strict concurrency cap.
 * - Silently skips when `gh` is missing or signed out.
 * - Pauses after a refusal (per repository) or a rate limit (globally).
 * - Never writes e-mail addresses or raw GitHub responses to logs.
 */
export function createCommitAuthorAvatarResolver(
  options: CommitAuthorAvatarResolverOptions,
): CommitAuthorAvatarResolver {
  const { exec, ghReady, log } = options
  const now = options.now ?? Date.now
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? COMMIT_AVATAR_MAX_CONCURRENT)
  const batchSize = Math.min(
    COMMIT_AVATAR_BATCH_SIZE,
    Math.max(1, options.batchSize ?? COMMIT_AVATAR_BATCH_SIZE),
  )
  const rateLimitBackoffMs = options.rateLimitBackoffMs ?? COMMIT_AVATAR_RATE_LIMIT_BACKOFF_MS
  const refusalBackoffMs = options.refusalBackoffMs ?? COMMIT_AVATAR_REFUSAL_BACKOFF_MS
  const authBackoffMs = options.authBackoffMs ?? COMMIT_AVATAR_AUTH_BACKOFF_MS
  const missingOidTtlMs = options.missingOidTtlMs ?? COMMIT_AVATAR_MISSING_OID_TTL_MS
  const maxEmailCache = Math.max(1, options.maxEmailCache ?? COMMIT_AVATAR_EMAIL_CACHE_SIZE)

  const emailCache = new Map<string, string | null>()
  const missingOidCache = new Map<string, number>()
  const inFlightByEmail = new Map<string, Promise<void>>()
  const repoRefusalUntil = new Map<string, number>()
  let rateLimitUntil = 0
  let authBackoffUntil = 0

  let active = 0
  const waiters: Array<() => void> = []

  async function acquireSlot(): Promise<void> {
    if (active < maxConcurrent) {
      active++
      return
    }
    await new Promise<void>((resolve) => waiters.push(resolve))
    active++
  }

  function releaseSlot(): void {
    active = Math.max(0, active - 1)
    const next = waiters.shift()
    if (next) next()
  }

  function isPaused(repoKey: string): boolean {
    const t = now()
    if (t < rateLimitUntil || t < authBackoffUntil) return true
    const refusedUntil = repoRefusalUntil.get(repoKey)
    if (refusedUntil !== undefined) {
      if (t < refusedUntil) return true
      repoRefusalUntil.delete(repoKey)
    }
    return false
  }

  function isOidMissing(repoKey: string, oid: string): boolean {
    const key = `${repoKey}:${oid}`
    const expiresAt = missingOidCache.get(key)
    if (expiresAt === undefined) return false
    if (now() < expiresAt) return true
    missingOidCache.delete(key)
    return false
  }

  async function runBatch(
    repo: GithubRepo,
    repoKey: string,
    cwd: string,
    batch: Array<{ oid: string; emails: string[] }>,
  ): Promise<void> {
    await acquireSlot()
    try {
      // Re-check pause state after waiting for a slot so a rate limit stops queued batches too.
      if (isPaused(repoKey)) return
      const oids = batch.map((item) => item.oid)
      const args = commitAuthorAvatarsArgs(repo.owner, repo.repo, oids)
      const result = await exec('gh', args, {
        cwd,
        timeoutMs: GH_TIMEOUT_MS,
        priority: 'low',
      })

      let outcome: CommitAuthorBatchOutcome
      if (result.failure !== null || result.code !== 0) {
        outcome = { kind: classifyExecFailure(result) }
      } else {
        let parsed: unknown
        try {
          parsed = JSON.parse(result.stdout) as unknown
        } catch {
          outcome = { kind: 'transient' }
        }
        outcome =
          parsed === undefined ? { kind: 'transient' } : mapCommitAuthorAvatars(parsed, oids)
      }

      if (outcome.kind === 'rate-limited') {
        rateLimitUntil = now() + rateLimitBackoffMs
        log?.('warn', 'Paused GitHub commit author avatar lookups after rate limit')
        return
      }
      if (outcome.kind === 'refused') {
        lruSet(repoRefusalUntil, repoKey, now() + refusalBackoffMs, REPO_REFUSAL_CACHE_SIZE)
        log?.('warn', 'Paused GitHub commit author avatar lookups for a repository after refusal')
        return
      }
      if (outcome.kind === 'auth-error') {
        authBackoffUntil = now() + authBackoffMs
        return
      }
      if (outcome.kind !== 'ok') return

      const missingUntil = now() + missingOidTtlMs
      for (const oid of outcome.missingOids) {
        lruSet(
          missingOidCache,
          `${repoKey}:${oid}`,
          missingUntil,
          COMMIT_AVATAR_MISSING_OID_CACHE_SIZE,
        )
      }
      for (const [email, url] of outcome.byEmail) {
        if (url !== null || !emailCache.has(email)) {
          lruSet(emailCache, email, url, maxEmailCache)
        }
      }
      // Cache confirmed misses only for commits that actually existed on GitHub.
      for (const item of batch) {
        if (!outcome.foundOids.has(item.oid)) continue
        for (const email of item.emails) {
          if (!emailCache.has(email)) {
            lruSet(emailCache, email, null, maxEmailCache)
          }
        }
      }
    } finally {
      releaseSlot()
    }
  }

  return {
    async lookup(repo, cwd, entries) {
      const requestedEmails = new Set<string>()
      const pendingWaiters: Promise<void>[] = []
      const oidToEmails = new Map<string, string[]>()
      const assignedEmails = new Set<string>()

      for (const entry of entries) {
        const oid = entry.oid.trim().toLowerCase()
        const validOid = SHA1_OID_RE.test(oid)
        for (const rawEmail of entry.emails) {
          const email = rawEmail.trim().toLowerCase()
          if (!email || email.endsWith(GITHUB_NOREPLY_DOMAIN)) continue
          requestedEmails.add(email)
          if (emailCache.has(email) || assignedEmails.has(email)) continue
          const inFlight = inFlightByEmail.get(email)
          if (inFlight) {
            pendingWaiters.push(inFlight)
            assignedEmails.add(email)
            continue
          }
          if (!validOid) continue
          const repoKey = `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`
          if (isOidMissing(repoKey, oid)) continue
          assignedEmails.add(email)
          const bucket = oidToEmails.get(oid)
          if (bucket) bucket.push(email)
          else oidToEmails.set(oid, [email])
        }
      }

      const repoKey = `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`
      if (oidToEmails.size > 0 && !isPaused(repoKey)) {
        const ready = await ghReady().catch(() => false)
        if (ready && !isPaused(repoKey)) {
          // Re-filter after awaiting ghReady so concurrent callers coalesce onto in-flight work.
          const remainingItems: Array<{ oid: string; emails: string[] }> = []
          for (const [oid, emails] of oidToEmails) {
            const uncached: string[] = []
            for (const email of emails) {
              if (emailCache.has(email)) continue
              const existing = inFlightByEmail.get(email)
              if (existing) {
                pendingWaiters.push(existing)
                continue
              }
              uncached.push(email)
            }
            if (uncached.length > 0) remainingItems.push({ oid, emails: uncached })
          }
          for (let start = 0; start < remainingItems.length; start += batchSize) {
            const chunk = remainingItems.slice(start, start + batchSize)
            const coveredEmails = chunk.flatMap((item) => item.emails)
            const promise = runBatch(repo, repoKey, cwd, chunk).finally(() => {
              for (const email of coveredEmails) {
                if (inFlightByEmail.get(email) === promise) inFlightByEmail.delete(email)
              }
            })
            for (const email of coveredEmails) {
              inFlightByEmail.set(email, promise)
            }
            pendingWaiters.push(promise)
          }
        }
      }

      if (pendingWaiters.length > 0) {
        await Promise.all(pendingWaiters)
      }

      const avatars: Record<string, string | null> = {}
      for (const email of requestedEmails) {
        if (emailCache.has(email)) {
          avatars[email] = lruGet(emailCache, email) ?? null
        }
      }
      return avatars
    },

    resetAuth() {
      authBackoffUntil = 0
    },
  }
}
