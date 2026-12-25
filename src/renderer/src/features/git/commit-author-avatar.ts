// Pure author avatar URL resolution, initials extraction, semantic palette selection,
// bounded host GitHub commit-author resolution, and deduplicated client-side avatar loading.

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { sha256 } from '@noble/hashes/sha2.js'
import { host } from '@renderer/lib/host'

export type CommitAuthorAvatarKind = 'github-id' | 'github-username' | 'gravatar' | 'none'

export interface CommitAuthorAvatarSource {
  /** Normalized key used to deduplicate avatar loads across commits. */
  cacheKey: string
  /** Resolved remote avatar URL (GitHub noreply or Gravatar with d=404), or null when none. */
  url: string | null
  kind: CommitAuthorAvatarKind
}

export interface AuthorAvatarPalette {
  id: 'fox' | 'slate' | 'sage' | 'indigo' | 'amber' | 'rose' | 'cyan' | 'plum'
  backgroundColor: string
  color: string
}

export interface UseCommitAuthorAvatarOptions {
  /** Repository path for GitHub commit-author lookup on non-noreply addresses. */
  projectPath?: string
  /** Commit OID on which this author/co-author appears. */
  commitOid?: string
  /** False when the commit is known to exist only locally (skips redundant GitHub lookup). */
  onRemote?: boolean
  /** True when the repository has a GitHub remote. */
  isGitHubRepo?: boolean
  /** False for off-screen overscan rows so network lookups only fire for rows in view. */
  active?: boolean
}

// Reuses Kettu's eight curated semantic two-tone avatar palettes from tokens.css
// (defined for light, paper, and dark themes with accessible contrast).
const AUTHOR_PALETTES: readonly AuthorAvatarPalette[] = [
  { id: 'fox', backgroundColor: 'var(--bot-avatar-fox-bg)', color: 'var(--bot-avatar-fox-fg)' },
  {
    id: 'slate',
    backgroundColor: 'var(--bot-avatar-slate-bg)',
    color: 'var(--bot-avatar-slate-fg)',
  },
  { id: 'sage', backgroundColor: 'var(--bot-avatar-sage-bg)', color: 'var(--bot-avatar-sage-fg)' },
  {
    id: 'indigo',
    backgroundColor: 'var(--bot-avatar-indigo-bg)',
    color: 'var(--bot-avatar-indigo-fg)',
  },
  {
    id: 'amber',
    backgroundColor: 'var(--bot-avatar-amber-bg)',
    color: 'var(--bot-avatar-amber-fg)',
  },
  { id: 'rose', backgroundColor: 'var(--bot-avatar-rose-bg)', color: 'var(--bot-avatar-rose-fg)' },
  { id: 'cyan', backgroundColor: 'var(--bot-avatar-cyan-bg)', color: 'var(--bot-avatar-cyan-fg)' },
  { id: 'plum', backgroundColor: 'var(--bot-avatar-plum-bg)', color: 'var(--bot-avatar-plum-fg)' },
] as const

const GITHUB_NOREPLY_DOMAIN = '@users.noreply.github.com'
const GITHUB_NOREPLY_ID_RE = /^([1-9]\d*)\+[^@\s]+@users\.noreply\.github\.com$/
const GITHUB_NOREPLY_USER_RE =
  /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)@users\.noreply\.github\.com$/
const STANDARD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SHA1_OID_RE = /^[0-9a-f]{40}$/i
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const LEADING_NON_ALNUM_RE = /^[^\p{L}\p{N}]+/u
const BOT_SUFFIX_RE = /\[bot\]$/i

const MAX_RESOLVED_CACHE = 500
const MAX_GITHUB_LOOKUP_CACHE = 1_000
const MAX_IMAGE_CACHE = 400
const MAX_CONCURRENT_LOADS = 6
const MAX_CONCURRENT_GITHUB_RPCS = 2
const GITHUB_RPC_BATCH_COMMITS = 6
const GITHUB_RPC_SETTLE_MS = 50
const IMAGE_LOAD_SETTLE_MS = 35
const FAILURE_RETRY_MS = 60_000
const GITHUB_UNAVAILABLE_RETRY_MS = 60_000

const textEncoder = new TextEncoder()
const resolvedSourceCache = new Map<string, CommitAuthorAvatarSource>()

function sha256Hex(input: string): string {
  const bytes = sha256(textEncoder.encode(input))
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0')
  }
  return hex
}

function cacheResolvedSource(
  email: string,
  source: CommitAuthorAvatarSource,
): CommitAuthorAvatarSource {
  resolvedSourceCache.set(email, source)
  if (resolvedSourceCache.size > MAX_RESOLVED_CACHE) {
    const oldest = resolvedSourceCache.keys().next().value
    if (oldest !== undefined) resolvedSourceCache.delete(oldest)
  }
  return source
}

/**
 * Resolves a commit author email into a deterministic GitHub noreply or Gravatar (d=404) avatar
 * source. Memoized across calls so scrolling long commit lists never recomputes hashes.
 */
export function resolveCommitAuthorAvatar(
  email: string | null | undefined,
): CommitAuthorAvatarSource {
  const normalized = (email ?? '').trim().toLowerCase()
  if (!normalized) return { cacheKey: '', url: null, kind: 'none' }

  const cached = resolvedSourceCache.get(normalized)
  if (cached) return cached

  if (normalized.endsWith(GITHUB_NOREPLY_DOMAIN)) {
    const idMatch = GITHUB_NOREPLY_ID_RE.exec(normalized)
    if (idMatch) {
      const url = `https://avatars.githubusercontent.com/u/${idMatch[1]}?s=40`
      return cacheResolvedSource(normalized, { cacheKey: url, url, kind: 'github-id' })
    }
    const userMatch = GITHUB_NOREPLY_USER_RE.exec(normalized)
    if (userMatch) {
      const url = `https://github.com/${userMatch[1]}.png?size=40`
      return cacheResolvedSource(normalized, { cacheKey: url, url, kind: 'github-username' })
    }
    // Do not send malformed GitHub noreply addresses to Gravatar.
    return cacheResolvedSource(normalized, { cacheKey: '', url: null, kind: 'none' })
  }

  if (STANDARD_EMAIL_RE.test(normalized)) {
    const hash = sha256Hex(normalized)
    const url = `https://www.gravatar.com/avatar/${hash}?s=40&d=404`
    return cacheResolvedSource(normalized, { cacheKey: url, url, kind: 'gravatar' })
  }

  return cacheResolvedSource(normalized, { cacheKey: '', url: null, kind: 'none' })
}

/** Convenience helper returning only the resolved avatar URL or null. */
export function resolveCommitAuthorAvatarUrl(email: string | null | undefined): string | null {
  return resolveCommitAuthorAvatar(email).url
}

function cleanDisplaySeed(name: string | null | undefined, email?: string | null): string {
  const trimmedName = (name ?? '').trim().replace(BOT_SUFFIX_RE, '').trim()
  if (trimmedName) return trimmedName

  const trimmedEmail = (email ?? '').trim()
  if (!trimmedEmail) return ''
  const at = trimmedEmail.indexOf('@')
  const local = at >= 0 ? trimmedEmail.slice(0, at) : trimmedEmail
  const plusMatch = /^\d+\+(.+)$/.exec(local)
  const raw = plusMatch ? plusMatch[1]! : local
  return raw.replace(BOT_SUFFIX_RE, '').trim()
}

function firstAlnumChar(segment: string): string {
  const stripped = segment.replace(LEADING_NON_ALNUM_RE, '')
  const chars = Array.from(stripped)
  return chars[0] ?? ''
}

/**
 * Extracts crisp 1-2 character initials for a commit author badge:
 * - CJK scripts (Han/Hiragana/Katakana/Hangul): single leading character for legibility at 18-20 px
 * - Multi-word or delimited ASCII names: first + last word initials uppercased
 * - Single-word names: single uppercased initial
 * - Empty name: falls back to email local part, then '?'
 */
export function extractAuthorInitials(
  name: string | null | undefined,
  email?: string | null,
): string {
  const seed = cleanDisplaySeed(name, email)
  if (!seed) return '?'

  const spaceParts = seed.split(/\s+/).map(firstAlnumChar).filter(Boolean)
  const leading = spaceParts[0] ?? Array.from(seed)[0] ?? ''
  if (!leading) return '?'

  if (CJK_CHAR_RE.test(leading)) {
    return leading
  }

  if (spaceParts.length >= 2) {
    return (leading + spaceParts[spaceParts.length - 1]!).toUpperCase()
  }

  // Handle delimited handles such as "john.doe", "mary-jane", or "ada_lovelace".
  const delimitedParts = seed
    .split(/[._-]+/)
    .map(firstAlnumChar)
    .filter(Boolean)
  if (delimitedParts.length >= 2 && !CJK_CHAR_RE.test(delimitedParts[0]!)) {
    return (delimitedParts[0]! + delimitedParts[delimitedParts.length - 1]!).toUpperCase()
  }

  return leading.toUpperCase()
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** Picks a deterministic semantic avatar palette based on author email (or name fallback). */
export function pickAuthorPalette(
  name: string | null | undefined,
  email?: string | null,
): AuthorAvatarPalette {
  const key = (email ?? '').trim().toLowerCase() || (name ?? '').trim().toLowerCase()
  if (!key) return AUTHOR_PALETTES[1]! // slate
  return AUTHOR_PALETTES[fnv1a32(key) % AUTHOR_PALETTES.length]!
}

type GithubLookupEntry =
  { status: 'found'; url: string } | { status: 'miss' } | { status: 'unavailable'; at: number }

const githubLookupCache = new Map<string, GithubLookupEntry>()
const githubListenersByEmail = new Map<string, Set<() => void>>()
const githubInFlightEmails = new Set<string>()
const githubPendingByProject = new Map<string, Map<string, Set<string>>>()
const githubBatchTimers = new Map<string, ReturnType<typeof setTimeout>>()
const githubRpcQueue: Array<{
  projectPath: string
  commits: Array<{ oid: string; emails: string[] }>
}> = []
let activeGithubRpcs = 0

function notifyGithubEmail(email: string): void {
  const listeners = githubListenersByEmail.get(email)
  if (!listeners) return
  for (const listener of [...listeners]) listener()
}

function setGithubLookupEntry(email: string, entry: GithubLookupEntry): void {
  githubLookupCache.delete(email)
  githubLookupCache.set(email, entry)
  while (githubLookupCache.size > MAX_GITHUB_LOOKUP_CACHE) {
    const oldest = githubLookupCache.keys().next().value
    if (oldest === undefined) break
    githubLookupCache.delete(oldest)
  }
  notifyGithubEmail(email)
}

function readGithubLookupEntry(email: string): GithubLookupEntry | null {
  const entry = githubLookupCache.get(email)
  if (!entry) return null
  if (entry.status === 'unavailable' && Date.now() - entry.at >= GITHUB_UNAVAILABLE_RETRY_MS) {
    githubLookupCache.delete(email)
    return null
  }
  return entry
}

function pumpGithubRpcQueue(): void {
  while (activeGithubRpcs < MAX_CONCURRENT_GITHUB_RPCS && githubRpcQueue.length > 0) {
    const job = githubRpcQueue.shift()!
    const allEmails = new Set<string>()
    for (const commit of job.commits) {
      for (const email of commit.emails) allEmails.add(email)
    }
    activeGithubRpcs++
    void host('git.commitAuthorAvatars', {
      projectPath: job.projectPath,
      commits: job.commits,
    })
      .then(
        (avatars) => {
          const now = Date.now()
          for (const email of allEmails) {
            if (Object.prototype.hasOwnProperty.call(avatars, email)) {
              const url = avatars[email]
              if (
                typeof url === 'string' &&
                url.startsWith('https://avatars.githubusercontent.com/')
              ) {
                setGithubLookupEntry(email, { status: 'found', url })
              } else {
                setGithubLookupEntry(email, { status: 'miss' })
              }
            } else if (!githubLookupCache.has(email)) {
              setGithubLookupEntry(email, { status: 'unavailable', at: now })
            }
          }
        },
        () => {
          const now = Date.now()
          for (const email of allEmails) {
            if (!githubLookupCache.has(email)) {
              setGithubLookupEntry(email, { status: 'unavailable', at: now })
            }
          }
        },
      )
      .finally(() => {
        for (const email of allEmails) githubInFlightEmails.delete(email)
        activeGithubRpcs--
        pumpGithubRpcQueue()
      })
  }
}

function flushGithubProject(projectPath: string): void {
  githubBatchTimers.delete(projectPath)
  const byOid = githubPendingByProject.get(projectPath)
  if (!byOid) return
  githubPendingByProject.delete(projectPath)

  const seenEmails = new Set<string>()
  const commits: Array<{ oid: string; emails: string[] }> = []
  for (const [oid, emails] of byOid) {
    const fresh: string[] = []
    for (const email of emails) {
      if (
        seenEmails.has(email) ||
        githubInFlightEmails.has(email) ||
        readGithubLookupEntry(email)
      ) {
        continue
      }
      seenEmails.add(email)
      githubInFlightEmails.add(email)
      fresh.push(email)
    }
    if (fresh.length > 0) commits.push({ oid, emails: fresh })
  }

  for (let start = 0; start < commits.length; start += GITHUB_RPC_BATCH_COMMITS) {
    githubRpcQueue.push({
      projectPath,
      commits: commits.slice(start, start + GITHUB_RPC_BATCH_COMMITS),
    })
  }
  pumpGithubRpcQueue()
}

function enqueueGithubAuthorLookup(
  projectPath: string,
  commitOid: string,
  email: string,
): () => void {
  if (githubInFlightEmails.has(email) || readGithubLookupEntry(email)) return () => {}
  let byOid = githubPendingByProject.get(projectPath)
  if (!byOid) {
    byOid = new Map()
    githubPendingByProject.set(projectPath, byOid)
  }
  let emails = byOid.get(commitOid)
  if (!emails) {
    emails = new Set()
    byOid.set(commitOid, emails)
  }
  emails.add(email)

  if (!githubBatchTimers.has(projectPath)) {
    const timer = setTimeout(() => flushGithubProject(projectPath), GITHUB_RPC_SETTLE_MS)
    githubBatchTimers.set(projectPath, timer)
  }

  return () => {
    const pending = githubPendingByProject.get(projectPath)
    const bucket = pending?.get(commitOid)
    if (!bucket) return
    bucket.delete(email)
    if (bucket.size === 0) pending!.delete(commitOid)
    if (pending!.size === 0) {
      githubPendingByProject.delete(projectPath)
      const timer = githubBatchTimers.get(projectPath)
      if (timer !== undefined) {
        clearTimeout(timer)
        githubBatchTimers.delete(projectPath)
      }
    }
  }
}

function subscribeGithubEmail(email: string | null, listener: () => void): () => void {
  if (!email) return () => {}
  let set = githubListenersByEmail.get(email)
  if (!set) {
    set = new Set()
    githubListenersByEmail.set(email, set)
  }
  set.add(listener)
  return () => {
    const current = githubListenersByEmail.get(email)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) githubListenersByEmail.delete(email)
  }
}

type AvatarEntry = { status: 'loaded'; dataUrl: string } | { status: 'failed'; at: number }

const imageCache = new Map<string, AvatarEntry>()
const listenersByUrl = new Map<string, Set<() => void>>()
const inFlightUrls = new Set<string>()
const pendingQueue: string[] = []
const queuedUrls = new Set<string>()
let activeLoads = 0

function notifyUrl(url: string): void {
  const listeners = listenersByUrl.get(url)
  if (!listeners) return
  for (const listener of [...listeners]) listener()
}

function setImageEntry(url: string, entry: AvatarEntry): void {
  imageCache.delete(url)
  imageCache.set(url, entry)
  while (imageCache.size > MAX_IMAGE_CACHE) {
    const oldest = imageCache.keys().next().value
    if (oldest === undefined) break
    imageCache.delete(oldest)
  }
  notifyUrl(url)
}

function readAvatarBridge(): ((url: string) => Promise<string | null>) | null {
  if (typeof window === 'undefined') return null
  const load = (
    window as { kettu?: { avatars?: { load?: (url: string) => Promise<string | null> } } }
  ).kettu?.avatars?.load
  return typeof load === 'function' ? load : null
}

function pumpLoadQueue(): void {
  while (activeLoads < MAX_CONCURRENT_LOADS && pendingQueue.length > 0) {
    const url = pendingQueue.shift()!
    queuedUrls.delete(url)
    const load = readAvatarBridge()
    if (!load) {
      setImageEntry(url, { status: 'failed', at: Date.now() })
      continue
    }
    inFlightUrls.add(url)
    activeLoads++
    void load(url)
      .then(
        (dataUrl) => {
          if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
            setImageEntry(url, { status: 'loaded', dataUrl })
          } else {
            setImageEntry(url, { status: 'failed', at: Date.now() })
          }
        },
        () => {
          setImageEntry(url, { status: 'failed', at: Date.now() })
        },
      )
      .finally(() => {
        inFlightUrls.delete(url)
        activeLoads--
        pumpLoadQueue()
      })
  }
}

function requestAvatarLoad(url: string): void {
  if (inFlightUrls.has(url) || queuedUrls.has(url)) return
  const existing = imageCache.get(url)
  if (existing?.status === 'loaded') return
  if (existing?.status === 'failed' && Date.now() - existing.at < FAILURE_RETRY_MS) return
  if (!readAvatarBridge()) return
  queuedUrls.add(url)
  pendingQueue.push(url)
  pumpLoadQueue()
}

function isImageFailed(url: string): boolean {
  const existing = imageCache.get(url)
  return existing?.status === 'failed' && Date.now() - existing.at < FAILURE_RETRY_MS
}

function subscribeUrl(url: string | null, listener: () => void): () => void {
  if (!url) return () => {}
  let set = listenersByUrl.get(url)
  if (!set) {
    set = new Set()
    listenersByUrl.set(url, set)
  }
  set.add(listener)
  return () => {
    const current = listenersByUrl.get(url)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listenersByUrl.delete(url)
  }
}

function snapshotUrl(url: string | null): string | null {
  if (!url) return null
  const entry = imageCache.get(url)
  return entry?.status === 'loaded' ? entry.dataUrl : null
}

/** Marks a loaded avatar URL as failed (for example after an img onError event). */
export function markCommitAuthorAvatarFailed(url: string | null): void {
  if (!url) return
  setImageEntry(url, { status: 'failed', at: Date.now() })
}

const getServerAvatarSnapshot = (): null => null

/**
 * Subscribes to the cached data: URL for a commit author/co-author email, resolving in order:
 * GitHub avatar (via noreply address or host `gh` commit lookup on GitHub repos) -> Gravatar
 * (`d=404`) -> initials fallback. Network fetches wait briefly and cancel on unmount so fast
 * scrolling never fetches avatars for rows that leave view.
 */
export function useCommitAuthorAvatar(
  email: string | null | undefined,
  options?: UseCommitAuthorAvatarOptions,
): {
  url: string | null
  imageSrc: string | null
} {
  const normalized = (email ?? '').trim().toLowerCase()
  const source = resolveCommitAuthorAvatar(normalized)
  const active = options?.active !== false
  const projectPath = options?.projectPath
  const commitOid = options?.commitOid
  const canLookupGithub =
    source.kind === 'gravatar' &&
    options?.isGitHubRepo === true &&
    Boolean(projectPath) &&
    Boolean(commitOid && SHA1_OID_RE.test(commitOid)) &&
    options?.onRemote !== false

  const subscribeGithub = useCallback(
    (listener: () => void) =>
      source.kind === 'gravatar' ? subscribeGithubEmail(normalized, listener) : () => {},
    [normalized, source.kind],
  )
  const getGithubSnapshot = useCallback(
    () => (source.kind === 'gravatar' ? readGithubLookupEntry(normalized) : null),
    [normalized, source.kind],
  )
  const githubEntry = useSyncExternalStore(
    subscribeGithub,
    getGithubSnapshot,
    getServerAvatarSnapshot,
  )

  const githubUrl = githubEntry?.status === 'found' ? githubEntry.url : null
  const subscribeGithubImage = useCallback(
    (listener: () => void) => subscribeUrl(githubUrl, listener),
    [githubUrl],
  )
  const getGithubImageSnapshot = useCallback(
    () => (githubUrl ? (imageCache.get(githubUrl) ?? null) : null),
    [githubUrl],
  )
  const githubImageEntry = useSyncExternalStore(
    subscribeGithubImage,
    getGithubImageSnapshot,
    getServerAvatarSnapshot,
  )

  // Determine the active candidate URL:
  // - Noreply addresses use their deterministic GitHub URL directly.
  // - Standard emails prefer a resolved GitHub URL; while a GitHub lookup is still pending on
  //   a GitHub repository, wait for it instead of eagerly requesting Gravatar.
  // - If GitHub has no avatar (or its image fails to load), fall back to Gravatar.
  let activeUrl: string | null = null
  if (source.kind === 'github-id' || source.kind === 'github-username') {
    activeUrl = source.url
  } else if (source.kind === 'gravatar') {
    if (githubUrl && !isImageFailed(githubUrl)) {
      activeUrl = githubUrl
    } else if (githubEntry !== null || !canLookupGithub) {
      activeUrl = source.url
    }
  }

  const subscribeImage = useCallback(
    (listener: () => void) => subscribeUrl(activeUrl, listener),
    [activeUrl],
  )
  const getImageSnapshot = useCallback(() => snapshotUrl(activeUrl), [activeUrl])
  const imageSrc = useSyncExternalStore(subscribeImage, getImageSnapshot, getServerAvatarSnapshot)

  // Queue host GitHub lookup only while the row stays in view and no cached result exists yet.
  useEffect(() => {
    if (!active || !canLookupGithub || !projectPath || !commitOid || githubEntry !== null) return
    return enqueueGithubAuthorLookup(projectPath, commitOid, normalized)
  }, [active, canLookupGithub, commitOid, githubEntry, normalized, projectPath])

  // Fetch the resolved image via main-process avatar cache (CSP-safe data: URL) only while in view.
  useEffect(() => {
    if (!active || !activeUrl) return
    const existing = imageCache.get(activeUrl)
    if (existing?.status === 'loaded') return
    if (existing?.status === 'failed' && Date.now() - existing.at < FAILURE_RETRY_MS) return
    const timer = setTimeout(() => requestAvatarLoad(activeUrl), IMAGE_LOAD_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [active, activeUrl, githubImageEntry])

  return { url: activeUrl, imageSrc }
}

/** Clears all client-side commit author avatar caches (intended for tests). */
export function clearCommitAuthorAvatarCache(): void {
  resolvedSourceCache.clear()
  githubLookupCache.clear()
  githubInFlightEmails.clear()
  githubPendingByProject.clear()
  for (const timer of githubBatchTimers.values()) clearTimeout(timer)
  githubBatchTimers.clear()
  githubRpcQueue.length = 0
  activeGithubRpcs = 0
  imageCache.clear()
  inFlightUrls.clear()
  pendingQueue.length = 0
  queuedUrls.clear()
  activeLoads = 0
}
