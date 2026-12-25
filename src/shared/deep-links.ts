// Read-only `kettu://` navigation deep links (`kettu://session/<id>`, `kettu://session/<host>/<id>`,
// `kettu://request/<id>`, `kettu://request/<host>/<id>`, `kettu://artifact/<id>[/...]`,
// and `kettu://project?...`).
// Shared across main, preload, and renderer without Node.js or DOM globals.
// Security invariant: navigation deep links ONLY focus existing sessions, artifacts, requests,
// or already-registered projects; they NEVER execute prompts, register new projects, or mutate
// application state.

import type { Project, SessionSummary } from './agent-host'
import { ARTIFACT_LINK_PREFIX, parseArtifactLink, type ArtifactPlace } from './artifact-links'
import { sessionBelongsToProject } from './project-ownership'
import { isKettuDeepLink } from './provider-links'
import { hostOfSessionKey, rawSessionId, sessionKey } from './session-keys'
import { REQUEST_ID_RE } from './thread-refs'

/** Hard cap on navigation deep-link length to reject oversized payloads safely. */
export const NAVIGATION_DEEP_LINK_MAX_CHARS = 4096

const MAX_SESSION_ID_CHARS = 200
const MAX_HOST_ID_CHARS = 128
const MAX_PROJECT_PATH_CHARS = 1024
const MAX_PROJECT_ID_CHARS = 256

const SESSION_ALLOWED_PARAMS: ReadonlySet<string> = new Set(['host'])
const PROJECT_ALLOWED_PARAMS: ReadonlySet<string> = new Set(['path', 'id', 'name', 'host'])

const WINDOWS_ABSOLUTE_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/

/** Read-only navigation commands sent from main to the renderer for external `kettu://` links. */
export type DeepLinkAppCommand =
  | { kind: 'open-project-target'; path?: string; id?: string; hostId?: string }
  | {
      kind: 'open-artifact'
      artifactId: string
      place?: ArtifactPlace | null
      fromDeepLink?: boolean
    }
  | {
      kind: 'open-request'
      requestId: string
      hostId?: string
      fromDeepLink?: boolean
    }

export type NavigationDeepLinkTarget =
  | {
      kind: 'session'
      sessionId: string
      hostId?: string
    }
  | {
      kind: 'project'
      path?: string
      id?: string
      hostId?: string
    }
  | {
      kind: 'artifact'
      artifactId: string
      place: ArtifactPlace | null
    }
  | {
      kind: 'request'
      requestId: string
      hostId?: string
    }

export type NavigationDeepLinkErrorReason =
  | 'not_navigation_link'
  | 'too_long'
  | 'invalid_url'
  | 'missing_target'
  | 'invalid_target'
  | 'invalid_params'

export type NavigationDeepLinkParseResult =
  | { ok: true; target: NavigationDeepLinkTarget }
  | { ok: false; reason: NavigationDeepLinkErrorReason }

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isValidIdentifier(value: string, maxChars: number): boolean {
  if (!value || value.length > maxChars) return false
  if (hasControlChars(value)) return false
  if (value.includes('/') || value.includes('\\')) return false
  if (value === '.' || value === '..' || value.includes('..')) return false
  return value.trim() === value && value.length > 0
}

function isValidProjectPath(value: string): boolean {
  if (!value || value.length > MAX_PROJECT_PATH_CHARS) return false
  if (hasControlChars(value)) return false
  if (TRAVERSAL_SEGMENT_RE.test(value)) return false
  return value.startsWith('/') || WINDOWS_ABSOLUTE_RE.test(value)
}

function decodeSingleSegment(pathname: string): string | null {
  const trimmed = pathname.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!trimmed) return ''
  if (trimmed.includes('/')) return null
  try {
    return decodeURIComponent(trimmed)
  } catch {
    return null
  }
}

function parseOptionalHost(params: URLSearchParams): { ok: true; hostId?: string } | { ok: false } {
  const values = params.getAll('host')
  if (values.length === 0) return { ok: true }
  if (values.length > 1) return { ok: false }
  const hostId = values[0]!.trim()
  if (!isValidIdentifier(hostId, MAX_HOST_ID_CHARS)) return { ok: false }
  return { ok: true, hostId }
}

/**
 * Parses a read-only `kettu://session/...` or `kettu://project...` navigation deep link.
 * Rejects unknown/mutating query parameters, embedded credentials, ports, fragments with payloads,
 * relative or traversal paths, and malformed identifiers.
 */
export function parseNavigationDeepLink(raw: string): NavigationDeepLinkParseResult {
  const trimmed = raw.trim()
  if (!trimmed || !isKettuDeepLink(trimmed)) {
    return { ok: false, reason: 'not_navigation_link' }
  }
  if (trimmed.length > NAVIGATION_DEEP_LINK_MAX_CHARS) {
    return { ok: false, reason: 'too_long' }
  }
  if (hasControlChars(trimmed)) {
    return { ok: false, reason: 'invalid_url' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'invalid_url' }
  }

  const host = parsed.hostname.toLowerCase()
  if (host !== 'session' && host !== 'project' && host !== 'artifact' && host !== 'request') {
    return { ok: false, reason: 'not_navigation_link' }
  }

  // Never accept embedded credentials, ports, or non-empty fragments on navigation links.
  if (parsed.username || parsed.password || parsed.port) {
    return { ok: false, reason: 'invalid_url' }
  }
  if (parsed.hash && parsed.hash !== '#') {
    return { ok: false, reason: 'invalid_params' }
  }

  // Reject raw dot-segment traversal before WHATWG URL normalization collapses `/..` to `/`.
  const afterScheme = trimmed.slice('kettu://'.length)
  const rawAuthorityAndPath = afterScheme.split(/[?#]/, 1)[0] ?? ''
  const slashIdx = rawAuthorityAndPath.indexOf('/')
  const rawPathname = slashIdx >= 0 ? rawAuthorityAndPath.slice(slashIdx) : ''
  if (TRAVERSAL_SEGMENT_RE.test(rawPathname) || /(?:^|\/)\.(?:\/|$)/.test(rawPathname)) {
    return { ok: false, reason: 'invalid_target' }
  }

  if (host === 'session') {
    for (const key of parsed.searchParams.keys()) {
      if (!SESSION_ALLOWED_PARAMS.has(key)) {
        return { ok: false, reason: 'invalid_params' }
      }
    }
    const hostResult = parseOptionalHost(parsed.searchParams)
    if (!hostResult.ok) return { ok: false, reason: 'invalid_params' }

    // The computer may come before the id, as a reply's own links name it, or as `host`, never both.
    const inPath = /^\/+([^/]+)\/([^/]+)\/*$/.exec(parsed.pathname)
    const pathHost = inPath ? decodeSingleSegment(inPath[1]!) : undefined
    if (pathHost !== undefined) {
      if (pathHost === null || !isValidIdentifier(pathHost, MAX_HOST_ID_CHARS)) {
        return { ok: false, reason: 'invalid_target' }
      }
      if (hostResult.hostId) return { ok: false, reason: 'invalid_params' }
    }
    const hostId = pathHost ?? hostResult.hostId

    const segment = decodeSingleSegment(inPath ? inPath[2]! : parsed.pathname)
    if (segment === '') return { ok: false, reason: 'missing_target' }
    if (segment === null || !isValidIdentifier(segment, MAX_SESSION_ID_CHARS)) {
      return { ok: false, reason: 'invalid_target' }
    }
    return {
      ok: true,
      target: {
        kind: 'session',
        sessionId: segment,
        ...(hostId ? { hostId } : {}),
      },
    }
  }

  if (host === 'artifact') {
    for (const _ of parsed.searchParams.keys()) {
      return { ok: false, reason: 'invalid_params' }
    }
    const trimmedPath = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '')
    if (!trimmedPath) return { ok: false, reason: 'missing_target' }
    if (trimmedPath.includes('//')) return { ok: false, reason: 'invalid_target' }
    const location = parseArtifactLink(`${ARTIFACT_LINK_PREFIX}${trimmedPath}`)
    if (!location) return { ok: false, reason: 'invalid_target' }
    if (location.place?.kind === 'range' && hasControlChars(location.place.sheet)) {
      return { ok: false, reason: 'invalid_target' }
    }
    return {
      ok: true,
      target: {
        kind: 'artifact',
        artifactId: location.artifactId,
        place: location.place,
      },
    }
  }

  if (host === 'request') {
    for (const key of parsed.searchParams.keys()) {
      if (!SESSION_ALLOWED_PARAMS.has(key)) {
        return { ok: false, reason: 'invalid_params' }
      }
    }
    const hostResult = parseOptionalHost(parsed.searchParams)
    if (!hostResult.ok) return { ok: false, reason: 'invalid_params' }

    const inPath = /^\/+([^/]+)\/([^/]+)\/*$/.exec(parsed.pathname)
    const pathHost = inPath ? decodeSingleSegment(inPath[1]!) : undefined
    if (pathHost !== undefined) {
      if (pathHost === null || !isValidIdentifier(pathHost, MAX_HOST_ID_CHARS)) {
        return { ok: false, reason: 'invalid_target' }
      }
      if (hostResult.hostId) return { ok: false, reason: 'invalid_params' }
    }
    const hostId = pathHost ?? hostResult.hostId

    const segment = decodeSingleSegment(inPath ? inPath[2]! : parsed.pathname)
    if (segment === '') return { ok: false, reason: 'missing_target' }
    if (segment === null || !REQUEST_ID_RE.test(segment)) {
      return { ok: false, reason: 'invalid_target' }
    }
    return {
      ok: true,
      target: {
        kind: 'request',
        requestId: segment,
        ...(hostId ? { hostId } : {}),
      },
    }
  }

  // `kettu://project`
  for (const key of parsed.searchParams.keys()) {
    if (!PROJECT_ALLOWED_PARAMS.has(key)) {
      return { ok: false, reason: 'invalid_params' }
    }
  }
  const hostResult = parseOptionalHost(parsed.searchParams)
  if (!hostResult.ok) return { ok: false, reason: 'invalid_params' }

  const pathValues = parsed.searchParams.getAll('path')
  const idValues = parsed.searchParams.getAll('id')
  const nameValues = parsed.searchParams.getAll('name')
  if (pathValues.length > 1 || idValues.length > 1 || nameValues.length > 1) {
    return { ok: false, reason: 'invalid_params' }
  }

  const segment = decodeSingleSegment(parsed.pathname)
  if (segment === null) {
    return { ok: false, reason: 'invalid_target' }
  }

  const rawPath = pathValues[0]
  const rawId = idValues[0]
  const rawName = nameValues[0]
  const targetSources = [
    rawPath !== undefined,
    rawId !== undefined,
    rawName !== undefined,
    segment !== '',
  ].filter(Boolean).length

  if (targetSources === 0) {
    return { ok: false, reason: 'missing_target' }
  }
  if (targetSources > 1) {
    return { ok: false, reason: 'invalid_params' }
  }

  if (rawPath !== undefined) {
    const projectPath = rawPath.trim()
    if (!isValidProjectPath(projectPath)) {
      return { ok: false, reason: 'invalid_target' }
    }
    return {
      ok: true,
      target: {
        kind: 'project',
        path: projectPath,
        ...(hostResult.hostId ? { hostId: hostResult.hostId } : {}),
      },
    }
  }

  const rawIdentifier = (rawId ?? rawName ?? segment).trim()
  if (
    !rawIdentifier ||
    rawIdentifier.length > MAX_PROJECT_ID_CHARS ||
    hasControlChars(rawIdentifier)
  ) {
    return { ok: false, reason: 'invalid_target' }
  }
  if (TRAVERSAL_SEGMENT_RE.test(rawIdentifier) || rawIdentifier === '.' || rawIdentifier === '..') {
    return { ok: false, reason: 'invalid_target' }
  }
  return {
    ok: true,
    target: {
      kind: 'project',
      id: rawIdentifier,
      ...(hostResult.hostId ? { hostId: hostResult.hostId } : {}),
    },
  }
}

/** Normalizes a project path for read-only equality comparison across trailing slashes and Windows separators. */
export function normalizeNavigationProjectPath(raw: string): string {
  const trimmed = raw.trim()
  if (WINDOWS_ABSOLUTE_RE.test(trimmed)) {
    const forward = trimmed.replace(/\\+/g, '/')
    if (/^[A-Za-z]:\/+$/.test(forward)) return `${forward[0]!.toLowerCase()}:/`
    return forward.replace(/\/+$/, '').toLowerCase()
  }
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '')
}

function pathBasename(raw: string): string {
  const normalized = raw.replace(/[\\/]+$/, '')
  const sep = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  return sep >= 0 ? normalized.slice(sep + 1) : normalized
}

export type ResolvedProjectNavigation<
  P extends Pick<Project, 'path' | 'name' | 'folders' | 'archivedAt'>,
> = { ok: true; project: P } | { ok: false; reason: 'not_found' | 'archived' | 'ambiguous' }

/**
 * Resolves a `kettu://project` navigation target strictly against already-registered projects.
 * Never registers or mutates unknown directories.
 */
export function resolveRegisteredProjectTarget<
  P extends Pick<Project, 'path' | 'name' | 'folders' | 'archivedAt'>,
>(
  projects: readonly P[],
  target: { path?: string; id?: string; hostId?: string },
  helpers: {
    hostOfPath: (qualifiedPath: string) => string | null
    rawPath: (qualifiedPath: string) => string
  },
): ResolvedProjectNavigation<P> {
  const expectedHost =
    target.hostId === undefined || target.hostId === 'local' || target.hostId === 'self'
      ? null
      : target.hostId
  const inScope = projects.filter((project) => helpers.hostOfPath(project.path) === expectedHost)

  if (target.path !== undefined) {
    const needle = normalizeNavigationProjectPath(target.path)
    let match = inScope.find(
      (project) => normalizeNavigationProjectPath(helpers.rawPath(project.path)) === needle,
    )
    if (!match) {
      match = inScope.find((project) =>
        (project.folders ?? []).some(
          (folder) => normalizeNavigationProjectPath(helpers.rawPath(folder)) === needle,
        ),
      )
    }
    if (!match) return { ok: false, reason: 'not_found' }
    if (match.archivedAt != null) return { ok: false, reason: 'archived' }
    return { ok: true, project: match }
  }

  const rawId = target.id?.trim()
  if (!rawId) return { ok: false, reason: 'not_found' }

  if (isValidProjectPath(rawId)) {
    const needle = normalizeNavigationProjectPath(rawId)
    let match = inScope.find(
      (project) => normalizeNavigationProjectPath(helpers.rawPath(project.path)) === needle,
    )
    if (!match) {
      match = inScope.find((project) =>
        (project.folders ?? []).some(
          (folder) => normalizeNavigationProjectPath(helpers.rawPath(folder)) === needle,
        ),
      )
    }
    if (match) {
      return match.archivedAt != null
        ? { ok: false, reason: 'archived' }
        : { ok: true, project: match }
    }
  }

  const lower = rawId.toLowerCase()
  const active = inScope.filter((project) => project.archivedAt == null)
  const matches = active.filter((project) => {
    const raw = helpers.rawPath(project.path)
    return project.name.trim().toLowerCase() === lower || pathBasename(raw).toLowerCase() === lower
  })
  if (matches.length === 1) return { ok: true, project: matches[0]! }
  if (matches.length > 1) return { ok: false, reason: 'ambiguous' }

  const archivedMatch = inScope.find((project) => {
    if (project.archivedAt == null) return false
    const raw = helpers.rawPath(project.path)
    return project.name.trim().toLowerCase() === lower || pathBasename(raw).toLowerCase() === lower
  })
  if (archivedMatch) return { ok: false, reason: 'archived' }
  return { ok: false, reason: 'not_found' }
}

export type ExistingSessionTargetMatch<S> =
  { status: 'found'; session: S } | { status: 'not_found' } | { status: 'ambiguous' }

/**
 * Resolves an existing session target strictly within the requested host scope, supporting both
 * bare keys and `kettu-host:<hostId>:<rawId>` keys. When `hostId` is omitted and multiple hosts
 * hold a session with the same raw ID, reports `'ambiguous'` instead of silently guessing.
 */
export function resolveExistingSessionTargetMatch<
  S extends Pick<SessionSummary, 'id' | 'projectPath'>,
>(
  sessionsById: Readonly<Record<string, S>>,
  target: { sessionId: string; hostId?: string },
  sessionHostOf: (session: S) => string | null,
): ExistingSessionTargetMatch<S> {
  const embeddedHost = hostOfSessionKey(target.sessionId)
  const raw = rawSessionId(target.sessionId)
  const expectedHost =
    target.hostId !== undefined
      ? target.hostId === 'local' || target.hostId === 'self'
        ? null
        : target.hostId
      : embeddedHost !== null
        ? embeddedHost
        : undefined

  if (expectedHost !== undefined) {
    const scoped = sessionKey(expectedHost, raw)
    const direct = Object.hasOwn(sessionsById, scoped) ? sessionsById[scoped] : undefined
    if (direct && sessionHostOf(direct) === expectedHost) {
      return { status: 'found', session: direct }
    }
    const bare = scoped !== raw && Object.hasOwn(sessionsById, raw) ? sessionsById[raw] : undefined
    if (bare && sessionHostOf(bare) === expectedHost) {
      return { status: 'found', session: bare }
    }
    return { status: 'not_found' }
  }

  const matches: S[] = []
  for (const session of Object.values(sessionsById)) {
    if (session.id === raw || rawSessionId(session.id) === raw) {
      matches.push(session)
    }
  }
  if (matches.length === 1) return { status: 'found', session: matches[0]! }
  if (matches.length > 1) return { status: 'ambiguous' }
  return { status: 'not_found' }
}

/**
 * Resolves an existing session target strictly within the requested host scope.
 * Returns null if the session does not exist, belongs to a different host, or is ambiguous.
 */
export function resolveExistingSessionTarget<S extends Pick<SessionSummary, 'id' | 'projectPath'>>(
  sessionsById: Readonly<Record<string, S>>,
  target: { sessionId: string; hostId?: string },
  sessionHostOf: (session: S) => string | null,
): S | null {
  const match = resolveExistingSessionTargetMatch(sessionsById, target, sessionHostOf)
  return match.status === 'found' ? match.session : null
}

/**
 * Picks the most recently updated active (non-archived, non-subagent, non-bot_main) session
 * belonging to a registered project for read-only project navigation, or null if none exists.
 */
export function pickProjectNavigationSession<
  S extends Pick<
    SessionSummary,
    'id' | 'projectPath' | 'projectOwner' | 'archivedAt' | 'origin' | 'updatedAt' | 'scratch'
  >,
>(
  sessions: readonly S[],
  project: Pick<Project, 'path' | 'folders'>,
  allProjects?: readonly Pick<Project, 'path' | 'folders'>[],
): S | null {
  let best: S | null = null
  for (const session of sessions) {
    if (session.archivedAt !== null) continue
    if (session.scratch) continue
    if (session.origin === 'subagent' || session.origin === 'bot_main') continue
    if (!sessionBelongsToProject(session, project, allProjects)) continue
    if (!best || session.updatedAt > best.updatedAt) {
      best = session
    }
  }
  return best
}
