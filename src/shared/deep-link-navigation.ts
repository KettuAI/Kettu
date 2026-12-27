// Cold-start hydration coordinator for read-only navigation deep links and app navigation commands.
// Pure shared module (no React, DOM, or Node.js dependencies): waits for initial local store
// hydration and targeted paired remote-host sync with bounded timeouts, cancellation on manual
// navigation, and latest-command superseding before reporting missing/unavailable targets.

import type { Project, SessionSummary } from './agent-host'
import type { ArtifactPlace } from './artifact-links'
import type { BotRequest } from './bots'
import type { HostConnection } from './remote/hosts'
import {
  pickProjectNavigationSession,
  resolveExistingSessionTargetMatch,
  resolveRegisteredProjectTarget,
} from './deep-links'

/** Bounded timeout waiting for initial local session/project hydration. */
export const DEEP_LINK_LOCAL_TIMEOUT_MS = 10_000

/** Bounded timeout waiting for a paired remote host to connect and sync its lists. */
export const DEEP_LINK_REMOTE_TIMEOUT_MS = 15_000

export type DeepLinkFailureReason =
  | 'session_not_found'
  | 'session_ambiguous'
  | 'artifact_not_found'
  | 'request_not_found'
  | 'project_not_found'
  | 'project_archived'
  | 'project_ambiguous'
  | 'host_unavailable'
  | 'load_failed'
  | 'timed_out'

export type DeepLinkNavigationCommand =
  | {
      kind: 'open-session'
      sessionId: string
      sideSessionId?: string
      entryId?: string
      hostId?: string
      fromDeepLink?: boolean
    }
  | {
      kind: 'open-project-target'
      path?: string
      id?: string
      hostId?: string
    }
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
  | {
      kind: 'open-task'
      taskId: string
    }

export interface DeepLinkRemoteHostInfo {
  id: string
  removed?: boolean
  connection: Pick<HostConnection, 'state'>
}

export type DeepLinkSessionLike = Pick<
  SessionSummary,
  'id' | 'projectPath' | 'projectOwner' | 'archivedAt' | 'origin' | 'updatedAt' | 'scratch'
>

export type DeepLinkProjectLike = Pick<Project, 'path' | 'name' | 'folders' | 'archivedAt'>

export interface DeepLinkArtifactLike {
  id: string
  version: number
  deletedAt?: number | null
}

export type DeepLinkRequestLike = Pick<
  BotRequest,
  'id' | 'botId' | 'sessionId' | 'targetHostId' | 'projectPath' | 'status'
>

export interface DeepLinkHydrationSnapshot<
  S extends DeepLinkSessionLike = SessionSummary,
  P extends DeepLinkProjectLike = Project,
  A extends DeepLinkArtifactLike = DeepLinkArtifactLike,
  R extends DeepLinkRequestLike = DeepLinkRequestLike,
> {
  sessionsById: Readonly<Record<string, S>>
  sessionsLoaded: boolean
  sessionsError: string | null
  projects: readonly P[]
  projectsLoaded: boolean
  projectsError: string | null
  artifactsById?: Readonly<Record<string, A>>
  hiddenArtifactIds?: ReadonlySet<string>
  artifactsLoaded?: boolean
  artifactsError?: string | null
  requestsById?: Readonly<Record<string, R>>
  botsLoaded?: boolean
  botsError?: string | null
  taskIds?: Readonly<Record<string, unknown>>
  tasksLoaded?: boolean
  tasksError?: string | null
  /** Local agent host connection has permanently failed or been revoked. */
  localHostFailed: boolean
  /** True when the client cannot connect to paired remote hosts (e.g. web client). */
  remoteHostsDisabled: boolean
  /** This computer's own id, which a link copied on another computer names it by. */
  selfHostId?: string | null
  /** Paired remote hosts reported by main, or null while initial host status is still loading. */
  remoteHosts: readonly DeepLinkRemoteHostInfo[] | null
  /** True when the device key failed to decrypt so no paired remote host can connect. */
  remoteHostsKeyFailed: boolean
  /** Whether a paired remote host's live session/project lists have been committed since launch. */
  isRemoteHostListed(hostId: string): boolean
  /** Whether a paired remote host's latest open-connection list sync failed. */
  isRemoteHostListsFailed(hostId: string): boolean
  /** Whether a paired remote host's artifact lists have been read since launch. */
  isRemoteHostArtifactsRead?(hostId: string): boolean
  /** Whether a paired remote host's latest artifact list read failed. */
  isRemoteHostArtifactsFailed?(hostId: string): boolean
  /** Whether a paired remote host's Bot list and requests have been loaded since launch. */
  isRemoteHostBotsLoaded?(hostId: string): boolean
  /** Whether a paired remote host's latest Bot list load failed. */
  isRemoteHostBotsFailed?(hostId: string): boolean
  /** Whether a paired remote host's task list has settled (loaded or failed) since launch. */
  isRemoteHostTasksSettled?(hostId: string): boolean
  /** Whether a paired remote host's task list failed to load, so a task it lacks may still exist. */
  isRemoteHostTasksFailed?(hostId: string): boolean
  /** Whether on-demand archived session summary lookup is supported for `hostId` (`null` = local). */
  canHydrateSession?(hostId: string | null): boolean
}

export type DeepLinkSessionHydrationResult<S> =
  { status: 'found'; summary: S } | { status: 'not_found' } | { status: 'error' }

export type DeepLinkArtifactHydrationResult<A> =
  { status: 'found'; artifact: A } | { status: 'not_found' } | { status: 'error' }

export type DeepLinkResolution<
  S,
  P,
  A extends DeepLinkArtifactLike = DeepLinkArtifactLike,
  R extends DeepLinkRequestLike = DeepLinkRequestLike,
> =
  | { kind: 'open-session'; summary: S; entryId: string | null; sideSessionId?: string }
  | { kind: 'open-project'; project: P; session: S | null }
  | { kind: 'open-artifact'; artifact: A; place: ArtifactPlace | null }
  | { kind: 'open-request'; request: R; session: S | null }
  | { kind: 'open-task'; taskId: string }
  | { kind: 'failed'; reason: DeepLinkFailureReason; notify: boolean }

export type DeepLinkHostScope =
  { kind: 'any' } | { kind: 'local' } | { kind: 'remote'; hostId: string }

/** Normalizes an optional deep-link `hostId` into local, remote, or unspecified (`any`) scope. */
export function normalizeDeepLinkHostScope(hostId: string | undefined): DeepLinkHostScope {
  if (hostId === undefined) return { kind: 'any' }
  if (hostId === 'local' || hostId === 'self') return { kind: 'local' }
  return { kind: 'remote', hostId }
}

type RemoteHostWaitState = 'pending' | 'ready' | 'unavailable' | 'failed'

function classifyRemoteHostState<
  S extends DeepLinkSessionLike,
  P extends DeepLinkProjectLike,
  A extends DeepLinkArtifactLike,
  R extends DeepLinkRequestLike,
>(
  snapshot: DeepLinkHydrationSnapshot<S, P, A, R>,
  hostId: string,
  mode: 'lists' | 'bots' = 'lists',
): RemoteHostWaitState {
  const isReady = (id: string) =>
    mode === 'bots'
      ? (snapshot.isRemoteHostBotsLoaded?.(id) ?? snapshot.isRemoteHostListed(id))
      : snapshot.isRemoteHostListed(id)
  const isFailed = (id: string) =>
    mode === 'bots'
      ? (snapshot.isRemoteHostBotsFailed?.(id) ?? snapshot.isRemoteHostListsFailed(id))
      : snapshot.isRemoteHostListsFailed(id)
  if (snapshot.remoteHostsDisabled || snapshot.remoteHostsKeyFailed) {
    return isReady(hostId) ? 'ready' : 'unavailable'
  }
  if (snapshot.remoteHosts === null) {
    return isReady(hostId) ? 'ready' : 'pending'
  }
  const host = snapshot.remoteHosts.find((entry) => entry.id === hostId)
  if (
    !host ||
    host.removed ||
    host.connection.state === 'stopped' ||
    host.connection.state === 'offline'
  ) {
    return 'unavailable'
  }
  if (host.connection.state === 'connecting') {
    return 'pending'
  }
  if (isReady(hostId)) return 'ready'
  if (isFailed(hostId)) return 'failed'
  return 'pending'
}

function hasAnyPendingRemoteHosts<
  S extends DeepLinkSessionLike,
  P extends DeepLinkProjectLike,
  A extends DeepLinkArtifactLike,
  R extends DeepLinkRequestLike,
>(
  snapshot: DeepLinkHydrationSnapshot<S, P, A, R>,
  mode: 'lists' | 'tasks' | 'artifacts' | 'bots',
): boolean {
  if (snapshot.remoteHostsDisabled || snapshot.remoteHostsKeyFailed) return false
  if (snapshot.remoteHosts === null) return true
  for (const host of snapshot.remoteHosts) {
    if (host.removed) continue
    if (host.connection.state === 'connecting') return true
    if (host.connection.state === 'online') {
      if (mode === 'tasks') {
        if (snapshot.isRemoteHostTasksSettled && !snapshot.isRemoteHostTasksSettled(host.id)) {
          return true
        }
      } else if (mode === 'artifacts') {
        if (
          snapshot.isRemoteHostArtifactsRead &&
          !snapshot.isRemoteHostArtifactsRead(host.id) &&
          !snapshot.isRemoteHostArtifactsFailed?.(host.id)
        ) {
          return true
        }
      } else if (mode === 'bots') {
        const loaded =
          snapshot.isRemoteHostBotsLoaded?.(host.id) ?? snapshot.isRemoteHostListed(host.id)
        const failed =
          snapshot.isRemoteHostBotsFailed?.(host.id) ?? snapshot.isRemoteHostListsFailed(host.id)
        if (!loaded && !failed) return true
      } else if (
        !snapshot.isRemoteHostListed(host.id) &&
        !snapshot.isRemoteHostListsFailed(host.id)
      ) {
        return true
      }
    }
  }
  return false
}

function anyRemoteTasksFailed<
  S extends DeepLinkSessionLike,
  P extends DeepLinkProjectLike,
  A extends DeepLinkArtifactLike,
  R extends DeepLinkRequestLike,
>(snapshot: DeepLinkHydrationSnapshot<S, P, A, R>): boolean {
  if (snapshot.remoteHostsDisabled) return false
  return (snapshot.remoteHosts ?? []).some(
    (host) => !host.removed && snapshot.isRemoteHostTasksFailed?.(host.id) === true,
  )
}

function anyRemoteArtifactsFailed<
  S extends DeepLinkSessionLike,
  P extends DeepLinkProjectLike,
  A extends DeepLinkArtifactLike,
  R extends DeepLinkRequestLike,
>(snapshot: DeepLinkHydrationSnapshot<S, P, A, R>): boolean {
  if (snapshot.remoteHostsDisabled) return false
  return (snapshot.remoteHosts ?? []).some(
    (host) => !host.removed && snapshot.isRemoteHostArtifactsFailed?.(host.id) === true,
  )
}

function projectFailureReason(
  reason: 'not_found' | 'archived' | 'ambiguous',
): DeepLinkFailureReason {
  if (reason === 'archived') return 'project_archived'
  if (reason === 'ambiguous') return 'project_ambiguous'
  return 'project_not_found'
}

function hostKeyOf(hostId: string | null): string {
  return hostId ?? ''
}

export interface DeepLinkNavigationCoordinatorOptions<
  S extends DeepLinkSessionLike = SessionSummary,
  P extends DeepLinkProjectLike = Project,
  A extends DeepLinkArtifactLike = DeepLinkArtifactLike,
  R extends DeepLinkRequestLike = DeepLinkRequestLike,
> {
  getSnapshot(): DeepLinkHydrationSnapshot<S, P, A, R>
  projectPathHelpers: {
    hostOfPath: (qualifiedPath: string) => string | null
    rawPath: (qualifiedPath: string) => string
  }
  sessionHostOf: (session: S) => string | null
  knownSessionHost?: (sessionId: string) => string | null
  requestHostsOf?: (request: R) => readonly (string | null)[]
  hydrateSession?: (
    sessionId: string,
    hostId: string | null,
  ) => Promise<DeepLinkSessionHydrationResult<S>>
  /** One-shot read-only refresh when an artifact link is missing from the cached lists. */
  hydrateArtifact?: (artifactId: string) => Promise<DeepLinkArtifactHydrationResult<A>>
  onResolve(resolution: DeepLinkResolution<S, P, A, R>): void
  onPendingChange?(pending: boolean): void
  localTimeoutMs?: number
  remoteTimeoutMs?: number
}

export interface DeepLinkNavigationCoordinator {
  /** Handles an incoming navigation command, superseding any earlier pending wait. */
  submit(command: DeepLinkNavigationCommand): void
  /** Re-evaluates the active pending wait (if any) after relevant store or host state changes. */
  notify(): void
  /** Cancels any active pending wait without invoking `onResolve`. */
  cancel(): void
  /** Whether a navigation command is currently waiting for initial hydration or host sync. */
  isPending(): boolean
  /** Cancels any active pending wait and cleans up timers. */
  dispose(): void
}

interface PendingNavigation<S, A extends DeepLinkArtifactLike> {
  token: number
  command: DeepLinkNavigationCommand
  timer: ReturnType<typeof setTimeout> | null
  hydratingHosts: Set<string>
  hydratedResults: Map<string, DeepLinkSessionHydrationResult<S>>
  hydratingArtifact: boolean
  hydratedArtifactResult: DeepLinkArtifactHydrationResult<A> | null
}

/**
 * Coordinates cold-start waiting for navigation deep links and app commands.
 * - Resolves synchronously with zero timers when target data is already present/loaded.
 * - Waits with bounded timeouts while local stores or targeted paired remote hosts hydrate.
 * - Supersedes earlier pending waits when a newer navigation command arrives.
 * - Cancels cleanly without toasting on manual user navigation or disposal.
 */
export function createDeepLinkNavigationCoordinator<
  S extends DeepLinkSessionLike = SessionSummary,
  P extends DeepLinkProjectLike = Project,
  A extends DeepLinkArtifactLike = DeepLinkArtifactLike,
  R extends DeepLinkRequestLike = DeepLinkRequestLike,
>(options: DeepLinkNavigationCoordinatorOptions<S, P, A, R>): DeepLinkNavigationCoordinator {
  const localTimeoutMs = options.localTimeoutMs ?? DEEP_LINK_LOCAL_TIMEOUT_MS
  const remoteTimeoutMs = options.remoteTimeoutMs ?? DEEP_LINK_REMOTE_TIMEOUT_MS
  let nextToken = 0
  let active: PendingNavigation<S, A> | null = null
  let pendingReported = false

  const setPendingState = (next: boolean): void => {
    if (pendingReported === next) return
    pendingReported = next
    options.onPendingChange?.(next)
  }

  const clearActive = (): void => {
    if (!active) return
    if (active.timer !== null) {
      clearTimeout(active.timer)
      active.timer = null
    }
    active = null
    setPendingState(false)
  }

  const finish = (resolution: DeepLinkResolution<S, P, A, R>): void => {
    clearActive()
    options.onResolve(resolution)
  }

  /** The command's computer, with this one's own id turned into `self`. */
  const targetHostId = (hostId: string | undefined): string | undefined =>
    hostId !== undefined && hostId === options.getSnapshot().selfHostId ? 'self' : hostId

  const matchesSessionScope = (summary: S, hostId: string | undefined): boolean => {
    const scope = normalizeDeepLinkHostScope(targetHostId(hostId))
    if (scope.kind === 'any') return true
    const actualHost = options.sessionHostOf(summary)
    return scope.kind === 'local' ? actualHost === null : actualHost === scope.hostId
  }

  const startSessionHydration = (
    pending: PendingNavigation<S, A>,
    sessionId: string,
    hostId: string | null,
  ): void => {
    const hydrate = options.hydrateSession
    if (!hydrate) return
    const key = hostKeyOf(hostId)
    if (pending.hydratingHosts.has(key) || pending.hydratedResults.has(key)) return
    pending.hydratingHosts.add(key)
    const { token } = pending
    let request: Promise<DeepLinkSessionHydrationResult<S>>
    try {
      request = hydrate(sessionId, hostId)
    } catch {
      request = Promise.resolve({ status: 'error' })
    }
    void request
      .then(
        (result) => result,
        (): DeepLinkSessionHydrationResult<S> => ({ status: 'error' }),
      )
      .then((result) => {
        if (!active || active.token !== token) return
        active.hydratingHosts.delete(key)
        active.hydratedResults.set(key, result)
        if (
          result.status === 'found' &&
          active.command.kind === 'open-session' &&
          matchesSessionScope(result.summary, active.command.hostId)
        ) {
          const entryId = active.command.entryId ?? null
          finish({ kind: 'open-session', summary: result.summary, entryId })
          return
        }
        evaluateActive(false)
      })
  }

  const startArtifactHydration = (pending: PendingNavigation<S, A>, artifactId: string): void => {
    const hydrate = options.hydrateArtifact
    if (!hydrate || pending.hydratingArtifact || pending.hydratedArtifactResult !== null) return
    pending.hydratingArtifact = true
    const { token } = pending
    let request: Promise<DeepLinkArtifactHydrationResult<A>>
    try {
      request = hydrate(artifactId)
    } catch {
      request = Promise.resolve({ status: 'error' })
    }
    void request
      .then(
        (result) => result,
        (): DeepLinkArtifactHydrationResult<A> => ({ status: 'error' }),
      )
      .then((result) => {
        if (!active || active.token !== token) return
        active.hydratingArtifact = false
        active.hydratedArtifactResult = result
        if (result.status === 'found' && active.command.kind === 'open-artifact') {
          finish({
            kind: 'open-artifact',
            artifact: result.artifact,
            place: active.command.place ?? null,
          })
          return
        }
        evaluateActive(false)
      })
  }

  const evaluateSession = (
    pending: PendingNavigation<S, A>,
    command: Extract<DeepLinkNavigationCommand, { kind: 'open-session' }>,
    snapshot: DeepLinkHydrationSnapshot<S, P, A, R>,
    timedOut: boolean,
  ): DeepLinkResolution<S, P, A, R> | 'wait' => {
    const hostId = targetHostId(command.hostId)
    const match = resolveExistingSessionTargetMatch(
      snapshot.sessionsById,
      {
        sessionId: command.sessionId,
        ...(hostId ? { hostId } : {}),
      },
      options.sessionHostOf,
    )
    if (match.status === 'found') {
      return {
        kind: 'open-session',
        summary: match.session,
        entryId: command.entryId ?? null,
        ...(command.sideSessionId ? { sideSessionId: command.sideSessionId } : {}),
      }
    }
    const notify = Boolean(command.fromDeepLink)
    if (match.status === 'ambiguous') {
      return { kind: 'failed', reason: 'session_ambiguous', notify }
    }

    if (timedOut) {
      return { kind: 'failed', reason: 'timed_out', notify }
    }

    const scope = normalizeDeepLinkHostScope(hostId)
    const ensureHydration = (hostId: string | null): 'wait' | 'error' | 'done' => {
      if (!options.hydrateSession || !snapshot.canHydrateSession?.(hostId)) return 'done'
      const key = hostKeyOf(hostId)
      if (pending.hydratingHosts.has(key)) return 'wait'
      const result = pending.hydratedResults.get(key)
      if (!result) {
        startSessionHydration(pending, command.sessionId, hostId)
        return 'wait'
      }
      if (result.status === 'error') return 'error'
      return 'done'
    }

    if (scope.kind === 'local') {
      const localReady = snapshot.sessionsLoaded
      const localFailed =
        !localReady && (snapshot.sessionsError !== null || snapshot.localHostFailed)
      if (!localReady && !localFailed) return 'wait'
      if (localFailed) return { kind: 'failed', reason: 'load_failed', notify }
      const hydrated = ensureHydration(null)
      if (hydrated === 'wait') return 'wait'
      if (hydrated === 'error') return { kind: 'failed', reason: 'load_failed', notify }
      return { kind: 'failed', reason: 'session_not_found', notify }
    }

    if (scope.kind === 'remote') {
      const hostState = classifyRemoteHostState(snapshot, scope.hostId)
      if (hostState === 'pending') return 'wait'
      if (hostState === 'unavailable') {
        return { kind: 'failed', reason: 'host_unavailable', notify }
      }
      if (hostState === 'failed') {
        return { kind: 'failed', reason: 'load_failed', notify }
      }
      const hydrated = ensureHydration(scope.hostId)
      if (hydrated === 'wait') return 'wait'
      if (hydrated === 'error') return { kind: 'failed', reason: 'load_failed', notify }
      return { kind: 'failed', reason: 'session_not_found', notify }
    }

    // Unspecified host (`scope.kind === 'any'`): wait for local hydration, optional local
    // archived-session check, and any connecting/syncing paired remote hosts.
    const localReady = snapshot.sessionsLoaded
    const localFailed = !localReady && (snapshot.sessionsError !== null || snapshot.localHostFailed)
    if (!localReady && !localFailed) return 'wait'

    let hydrationErrored = false
    if (localReady) {
      const localHydrated = ensureHydration(null)
      if (localHydrated === 'wait') return 'wait'
      if (localHydrated === 'error') hydrationErrored = true
    }

    const knownRemoteHost = options.knownSessionHost?.(command.sessionId) ?? null
    if (knownRemoteHost !== null) {
      const knownState = classifyRemoteHostState(snapshot, knownRemoteHost)
      if (knownState === 'pending') return 'wait'
      if (knownState === 'ready') {
        const remoteHydrated = ensureHydration(knownRemoteHost)
        if (remoteHydrated === 'wait') return 'wait'
        if (remoteHydrated === 'error') hydrationErrored = true
      }
    }

    if (hasAnyPendingRemoteHosts(snapshot, 'lists')) return 'wait'
    if (localFailed || hydrationErrored) {
      return { kind: 'failed', reason: 'load_failed', notify }
    }
    return { kind: 'failed', reason: 'session_not_found', notify }
  }

  const evaluateProject = (
    command: Extract<DeepLinkNavigationCommand, { kind: 'open-project-target' }>,
    snapshot: DeepLinkHydrationSnapshot<S, P, A, R>,
    timedOut: boolean,
  ): DeepLinkResolution<S, P, A, R> | 'wait' => {
    const resolveNow = () =>
      resolveRegisteredProjectTarget(snapshot.projects, command, options.projectPathHelpers)

    const openResolved = (project: P): DeepLinkResolution<S, P, A, R> => ({
      kind: 'open-project',
      project,
      session: pickProjectNavigationSession(
        Object.values(snapshot.sessionsById),
        project,
        snapshot.projects,
      ),
    })

    if (timedOut) {
      const fallback = resolveNow()
      if (fallback.ok) return openResolved(fallback.project)
      return { kind: 'failed', reason: 'timed_out', notify: true }
    }

    const targetHost =
      command.hostId === undefined || command.hostId === 'local' || command.hostId === 'self'
        ? null
        : command.hostId

    if (targetHost === null) {
      const projectsReady = snapshot.projectsLoaded
      const projectsFailed =
        !projectsReady && (snapshot.projectsError !== null || snapshot.localHostFailed)
      if (!projectsReady && !projectsFailed) return 'wait'
      if (projectsFailed) {
        return { kind: 'failed', reason: 'load_failed', notify: true }
      }
      const resolved = resolveNow()
      if (!resolved.ok) {
        return { kind: 'failed', reason: projectFailureReason(resolved.reason), notify: true }
      }
      const sessionsSettled =
        snapshot.sessionsLoaded || snapshot.sessionsError !== null || snapshot.localHostFailed
      if (!sessionsSettled) return 'wait'
      return openResolved(resolved.project)
    }

    const hostState = classifyRemoteHostState(snapshot, targetHost)
    if (hostState === 'pending') return 'wait'
    if (hostState === 'ready') {
      const resolved = resolveNow()
      if (resolved.ok) return openResolved(resolved.project)
      return { kind: 'failed', reason: projectFailureReason(resolved.reason), notify: true }
    }

    // Host is offline/unavailable or its refresh failed: still allow opening a cached project
    // already present in the store, otherwise report why the host could not be reached.
    const fallback = resolveNow()
    if (fallback.ok) return openResolved(fallback.project)
    if (fallback.reason !== 'not_found') {
      return { kind: 'failed', reason: projectFailureReason(fallback.reason), notify: true }
    }
    return {
      kind: 'failed',
      reason: hostState === 'unavailable' ? 'host_unavailable' : 'load_failed',
      notify: true,
    }
  }

  const evaluateArtifact = (
    pending: PendingNavigation<S, A>,
    command: Extract<DeepLinkNavigationCommand, { kind: 'open-artifact' }>,
    snapshot: DeepLinkHydrationSnapshot<S, P, A, R>,
    timedOut: boolean,
  ): DeepLinkResolution<S, P, A, R> | 'wait' => {
    const notify = Boolean(command.fromDeepLink)
    if (snapshot.hiddenArtifactIds?.has(command.artifactId)) {
      return { kind: 'failed', reason: 'artifact_not_found', notify }
    }
    const found =
      snapshot.artifactsById && Object.hasOwn(snapshot.artifactsById, command.artifactId)
        ? snapshot.artifactsById[command.artifactId]!
        : null
    if (found) {
      return { kind: 'open-artifact', artifact: found, place: command.place ?? null }
    }
    if (timedOut) {
      return { kind: 'failed', reason: 'timed_out', notify }
    }
    const localReady = snapshot.artifactsLoaded ?? true
    const localFailed =
      !localReady && ((snapshot.artifactsError ?? null) !== null || snapshot.localHostFailed)
    if (!localReady && !localFailed) return 'wait'
    if (hasAnyPendingRemoteHosts(snapshot, 'artifacts')) return 'wait'

    if (options.hydrateArtifact && !localFailed) {
      if (pending.hydratingArtifact) return 'wait'
      if (pending.hydratedArtifactResult === null) {
        startArtifactHydration(pending, command.artifactId)
        return 'wait'
      }
      if (pending.hydratedArtifactResult.status === 'error') {
        return { kind: 'failed', reason: 'load_failed', notify }
      }
    }

    if (localFailed || anyRemoteArtifactsFailed(snapshot)) {
      return { kind: 'failed', reason: 'load_failed', notify }
    }
    return { kind: 'failed', reason: 'artifact_not_found', notify }
  }

  const evaluateRequest = (
    command: Extract<DeepLinkNavigationCommand, { kind: 'open-request' }>,
    snapshot: DeepLinkHydrationSnapshot<S, P, A, R>,
    timedOut: boolean,
  ): DeepLinkResolution<S, P, A, R> | 'wait' => {
    const notify = Boolean(command.fromDeepLink)
    const hostId = targetHostId(command.hostId)
    const scope = normalizeDeepLinkHostScope(hostId)
    const request =
      snapshot.requestsById && Object.hasOwn(snapshot.requestsById, command.requestId)
        ? snapshot.requestsById[command.requestId]!
        : null
    const matchesScope = (req: R): boolean => {
      if (scope.kind === 'any') return true
      const hosts = options.requestHostsOf ? options.requestHostsOf(req) : [req.targetHostId]
      return scope.kind === 'local' ? hosts.includes(null) : hosts.includes(scope.hostId)
    }
    if (request && matchesScope(request)) {
      const session =
        request.sessionId && Object.hasOwn(snapshot.sessionsById, request.sessionId)
          ? snapshot.sessionsById[request.sessionId]!
          : null
      return { kind: 'open-request', request, session }
    }
    if (timedOut) {
      return { kind: 'failed', reason: 'timed_out', notify }
    }

    if (scope.kind === 'local') {
      const localReady = snapshot.botsLoaded ?? true
      const localFailed =
        !localReady && ((snapshot.botsError ?? null) !== null || snapshot.localHostFailed)
      if (!localReady && !localFailed) return 'wait'
      if (localFailed) return { kind: 'failed', reason: 'load_failed', notify }
      return { kind: 'failed', reason: 'request_not_found', notify }
    }

    if (scope.kind === 'remote') {
      const hostState = classifyRemoteHostState(snapshot, scope.hostId, 'bots')
      if (hostState === 'pending') return 'wait'
      if (hostState === 'unavailable') {
        return { kind: 'failed', reason: 'host_unavailable', notify }
      }
      if (hostState === 'failed') {
        return { kind: 'failed', reason: 'load_failed', notify }
      }
      return { kind: 'failed', reason: 'request_not_found', notify }
    }

    const localReady = snapshot.botsLoaded ?? true
    const localFailed =
      !localReady && ((snapshot.botsError ?? null) !== null || snapshot.localHostFailed)
    if (!localReady && !localFailed) return 'wait'
    if (hasAnyPendingRemoteHosts(snapshot, 'bots')) return 'wait'
    if (localFailed) return { kind: 'failed', reason: 'load_failed', notify }
    return { kind: 'failed', reason: 'request_not_found', notify }
  }

  const evaluateTask = (
    command: Extract<DeepLinkNavigationCommand, { kind: 'open-task' }>,
    snapshot: DeepLinkHydrationSnapshot<S, P, A, R>,
    timedOut: boolean,
  ): DeepLinkResolution<S, P, A, R> | 'wait' => {
    if (snapshot.taskIds && command.taskId in snapshot.taskIds) {
      return { kind: 'open-task', taskId: command.taskId }
    }
    if (timedOut) {
      return { kind: 'failed', reason: 'timed_out', notify: false }
    }
    const localSettled =
      (snapshot.tasksLoaded ?? true) ||
      (snapshot.tasksError ?? null) !== null ||
      snapshot.localHostFailed
    if (!localSettled) return 'wait'
    if (hasAnyPendingRemoteHosts(snapshot, 'tasks')) return 'wait'
    // A list that failed says nothing about the task: its page says so and tries again.
    if ((snapshot.tasksError ?? null) !== null || anyRemoteTasksFailed(snapshot)) {
      return { kind: 'open-task', taskId: command.taskId }
    }
    return { kind: 'failed', reason: 'session_not_found', notify: false }
  }

  const timeoutFor = (
    command: DeepLinkNavigationCommand,
    snapshot: DeepLinkHydrationSnapshot<S, P, A, R>,
  ): number => {
    if (command.kind === 'open-project-target') {
      const isLocal =
        command.hostId === undefined || command.hostId === 'local' || command.hostId === 'self'
      return isLocal ? localTimeoutMs : remoteTimeoutMs
    }
    if (command.kind === 'open-session') {
      const scope = normalizeDeepLinkHostScope(command.hostId)
      if (scope.kind === 'local') return localTimeoutMs
      if (scope.kind === 'remote') return remoteTimeoutMs
      return hasAnyPendingRemoteHosts(snapshot, 'lists') ? remoteTimeoutMs : localTimeoutMs
    }
    if (command.kind === 'open-request') {
      const scope = normalizeDeepLinkHostScope(command.hostId)
      if (scope.kind === 'local') return localTimeoutMs
      if (scope.kind === 'remote') return remoteTimeoutMs
      return hasAnyPendingRemoteHosts(snapshot, 'bots') ? remoteTimeoutMs : localTimeoutMs
    }
    if (command.kind === 'open-artifact') {
      return hasAnyPendingRemoteHosts(snapshot, 'artifacts') ? remoteTimeoutMs : localTimeoutMs
    }
    return hasAnyPendingRemoteHosts(snapshot, 'tasks') ? remoteTimeoutMs : localTimeoutMs
  }

  const evaluateActive = (timedOut: boolean): void => {
    const pending = active
    if (!pending) return
    const snapshot = options.getSnapshot()
    let outcome: DeepLinkResolution<S, P, A, R> | 'wait'
    switch (pending.command.kind) {
      case 'open-session':
        outcome = evaluateSession(pending, pending.command, snapshot, timedOut)
        break
      case 'open-project-target':
        outcome = evaluateProject(pending.command, snapshot, timedOut)
        break
      case 'open-artifact':
        outcome = evaluateArtifact(pending, pending.command, snapshot, timedOut)
        break
      case 'open-request':
        outcome = evaluateRequest(pending.command, snapshot, timedOut)
        break
      case 'open-task':
        outcome = evaluateTask(pending.command, snapshot, timedOut)
        break
    }
    // Guard in case a synchronous callback cancelled or replaced `active`.
    if (active !== pending) return
    if (outcome !== 'wait') {
      finish(outcome)
      return
    }
    if (pending.timer === null) {
      const ms = timeoutFor(pending.command, snapshot)
      const { token } = pending
      pending.timer = setTimeout(() => {
        if (!active || active.token !== token) return
        active.timer = null
        evaluateActive(true)
      }, ms)
      setPendingState(true)
    }
  }

  return {
    submit(command) {
      clearActive()
      active = {
        token: ++nextToken,
        command,
        timer: null,
        hydratingHosts: new Set(),
        hydratedResults: new Map(),
        hydratingArtifact: false,
        hydratedArtifactResult: null,
      }
      evaluateActive(false)
    },
    notify() {
      if (!active) return
      evaluateActive(false)
    },
    cancel() {
      clearActive()
    },
    isPending() {
      return active !== null
    },
    dispose() {
      clearActive()
    },
  }
}
