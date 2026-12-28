import { realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Project } from '@shared/agent-host'
import {
  BOT_WORKING_STATUSES,
  botProjectBasename,
  checkBotExtraFolderSafety,
  effectiveAuthorizedHosts,
  effectiveExtraFolders,
  filterAuthorizedTargets,
  inferBotFolderPlatform,
  isAbsoluteBotFolderPath,
  isBotPlaceGrant,
  isHomeRelativeBotFolderPath,
  listUnassignedHosts,
  isBotPathEqualOrInside,
  normalizeBotProjectPath,
  resolveAuthorizedTarget,
  type AuthorizedBotTargetResult,
  type Bot,
  type BotAuthorizedHost,
  type BotCheckFolderResult,
  type BotGrant,
  type BotGrantLevel,
  type BotHostProjectMode,
  type BotHostTarget,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotTemporaryGrant,
  type BotUnassignedHostIndex,
  type BotView,
} from '@shared/bots'
import {
  authorizedHostsFromGrants,
  grantLevelForTarget,
  grantLevelRank,
  normalizeBotGrants,
} from '@shared/bot-grants'
import { toHostTargetProject, type HostTargetProject } from '@shared/host-dispatch'
import { hostReachable, hostsUnansweredText, staleHost, unreachableText } from '@shared/host-reach'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams, notFound } from '../errors'
import { canonicalizePath } from '../paths'
import type { BotStorage } from './storage'
import type { WatchedMap } from './manager-state'
import type { BotManagerDeps, BotTargetAccessCardDraft } from './manager-deps'
import { REMOTE_TARGETS_TTL_MS } from './manager-timings'
import { targetPolicy } from './grants'
import { botChangeError } from './agent-checks'
import {
  applyRemoteTargetProjects,
  buildLocalBotTarget,
  mergeOfflineRemoteTargets,
  projectListToTargetProjects,
  targetProjectsSignature,
} from './target-cache'

export { stillAway } from './target-cache'

/** What it needs of the Bot manager. */
export interface BotTargetsHost {
  readonly deps: BotManagerDeps
  readonly storage: BotStorage
  readonly bots: Map<string, Bot>
  readonly requests: Map<string, BotRequest>
  readonly temporaryGrants: WatchedMap<string, BotTemporaryGrant[]>
  loaded(): boolean
  disposed(): boolean
  readonly activeRequestStarts: Set<string>
  now(): number
  load(): Promise<void>
  writeBot(botId: string, write: () => Promise<void>): Promise<void>
  openChatSessions(bot: Bot): string[]
  emitBotChanged(bot: Bot, options?: { refreshRole?: boolean }): Promise<BotView>
  temporaryGrantKey(botId: string, sessionId: string): string
  getTemporaryGrants(botId: string, sessionId?: string | null): BotTemporaryGrant[]
  callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer>
  startWaitingFor(hostId: string): Promise<void>
  /** Tells the clients and the open chats that the computers read otherwise now. */
  targetsChanged(): void
}

/** The computers, projects and folders a Bot may work in, and granting them. */
export class BotTargets {
  /** Cached remote host targets from the latest query. */
  remoteTargetsCache: BotHostTarget[] = []
  remoteTargetsCacheAt = 0
  /** Coalesces concurrent raw `list_targets` remote probes so callers with different timeouts share one RPC. */
  remoteTargetsInFlight: { epoch: number; promise: Promise<BotRemoteAnswer> } | null = null
  /** Monotonic invalidation epoch bumped on remote host lifecycle/rename events so stale probes never poison freshness. */
  remoteTargetsEpoch = 0
  /** The epoch in which the last list got no answer; null once one did. */
  private unansweredEpoch: number | null = null
  /** Whether it got none because macOS paused the app. */
  private appPaused = false
  private localProjectsSignature: string | null = null

  constructor(private readonly host: BotTargetsHost) {}

  /** Invalidates cached remote targets and any in-flight probe so the next read fetches fresh data. */
  invalidateRemoteTargets(): void {
    this.remoteTargetsEpoch += 1
    this.remoteTargetsInFlight = null
    this.remoteTargetsCacheAt = 0
  }

  /** Dirties Bot contexts and notifies clients when target-relevant local project metadata changes. */
  onLocalProjectsChanged(projects: readonly Project[]): boolean {
    const next = targetProjectsSignature(
      projectListToTargetProjects(projects, this.host.deps.platform),
    )
    if (this.localProjectsSignature === next) return false
    this.localProjectsSignature = next
    this.host.targetsChanged()
    return true
  }

  /** Applies a remote project-list change, invalidating stale cache entries when target metadata changed. */
  onRemoteProjectsChanged(hostId: string, projects?: readonly HostTargetProject[]): boolean {
    const { changed, nextCache } = applyRemoteTargetProjects(
      this.remoteTargetsCache,
      hostId,
      projects,
    )
    if (!changed) return false
    this.remoteTargetsCache = nextCache
    this.invalidateRemoteTargets()
    this.host.targetsChanged()
    return true
  }

  private applyRemoteTargets(
    rawRemotes: BotHostTarget[],
    markFresh = true,
    options?: { skipWaitingTrigger?: boolean },
  ): BotHostTarget[] {
    const remotes = mergeOfflineRemoteTargets(rawRemotes, this.remoteTargetsCache)
    this.remoteTargetsCache = remotes
    this.remoteTargetsCacheAt = markFresh ? this.host.now() : 0
    if (this.unansweredEpoch !== null) {
      this.unansweredEpoch = null
      this.host.targetsChanged()
    }
    if (markFresh && !options?.skipWaitingTrigger && !this.host.disposed()) {
      for (const remote of remotes) {
        if (!hostReachable(remote) || !remote.hostId) continue
        if (this.hasReconcilableWaitingForHost(remote.hostId)) {
          void this.host.startWaitingFor(remote.hostId).catch((error: unknown) => {
            this.host.deps.log(
              'warn',
              `Could not reconcile waiting Bot work for ${remote.hostId}: ${String(error)}`,
            )
          })
        }
      }
    }
    return remotes
  }

  /**
   * Keeps the paired hosts known from before when the bridge does not answer, marked stale, so
   * callers tell a computer that cannot be asked now from one that is offline or not paired.
   */
  private degradeCachedRemoteTargets(answer: BotRemoteAnswer): BotHostTarget[] {
    const paused = !answer.ok && answer.paused === true
    this.appPaused = paused
    this.remoteTargetsCache = this.remoteTargetsCache.map((host) => staleHost(host, paused))
    this.remoteTargetsCacheAt = 0
    this.unansweredEpoch = this.remoteTargetsEpoch
    return this.remoteTargetsCache
  }

  /** The bridge's answer to a list that had timed out: it is there again, and so are the hosts. */
  lateTargets(data: unknown): void {
    if (this.host.disposed() || !Array.isArray(data)) return
    if (this.unansweredEpoch !== this.remoteTargetsEpoch) return
    this.applyRemoteTargets(data as BotHostTarget[])
  }

  /** Why a computer is not among the targets. */
  private missingReason(hostId: string): string {
    return this.unansweredEpoch !== null
      ? hostsUnansweredText(this.appPaused)
      : `Remote computer "${hostId}" is not a paired host.`
  }

  /** Discovers the local Home Host and every paired remote host. */
  async discoverAllTargets(options?: {
    skipRemote?: boolean
    allowCached?: boolean
    remoteTimeoutMs?: number
    skipWaitingTrigger?: boolean
  }): Promise<BotHostTarget[]> {
    const { targets } = await this.discoverAllTargetsWithStatus(options)
    return targets
  }

  async discoverAllTargetsWithStatus(options?: {
    skipRemote?: boolean
    allowCached?: boolean
    remoteTimeoutMs?: number
    skipWaitingTrigger?: boolean
  }): Promise<{ targets: BotHostTarget[]; remoteOk: boolean }> {
    await this.host.load()
    // Count all listed active sessions on this host so local and remote `load.workingSessions`
    // share the same definition (starting, running, or awaiting_permission sessions).
    const selfWorking = this.host.deps.sessions.countWorkingSessions
      ? this.host.deps.sessions.countWorkingSessions()
      : [...this.host.requests.values()].filter(
          (r) => r.targetHostId === null && BOT_WORKING_STATUSES.has(r.status),
        ).length
    const rawLocalProjects = this.host.deps.projectsScanned
      ? await this.host.deps.projectsScanned()
      : this.host.deps.projects()
    const localProjects = projectListToTargetProjects(rawLocalProjects, this.host.deps.platform)
    this.localProjectsSignature = targetProjectsSignature(localProjects)
    const selfTarget = buildLocalBotTarget({
      hostName: this.host.deps.hostName(),
      platform: this.host.deps.platform,
      projects: localProjects,
      agents: this.host.deps.agents(),
      workingSessions: selfWorking,
    })
    if (options?.skipRemote) {
      return { targets: [selfTarget], remoteOk: true }
    }
    if (
      options?.allowCached &&
      this.remoteTargetsCacheAt > 0 &&
      this.host.now() - this.remoteTargetsCacheAt < REMOTE_TARGETS_TTL_MS
    ) {
      return { targets: [selfTarget, ...this.remoteTargetsCache], remoteOk: true }
    }
    let inFlight = this.remoteTargetsInFlight
    if (!inFlight) {
      const epoch = this.remoteTargetsEpoch
      const promise = this.host.callRemote({ kind: 'list_targets' }).finally(() => {
        if (this.remoteTargetsInFlight?.promise === promise) {
          this.remoteTargetsInFlight = null
        }
      })
      inFlight = { epoch, promise }
      this.remoteTargetsInFlight = inFlight
    }
    const { epoch, promise: remoteCall } = inFlight
    let remoteRes: BotRemoteAnswer | null
    if (options?.remoteTimeoutMs && options.remoteTimeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null
      remoteRes = await Promise.race([
        remoteCall,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), options.remoteTimeoutMs)
          timer.unref?.()
        }),
      ])
      if (timer) clearTimeout(timer)
      if (remoteRes === null) {
        // Detach a timed-out probe from future callers so a hung bridge call cannot jam later
        // probes, while existing concurrent waiters keep awaiting `remoteCall` uninterrupted.
        if (this.remoteTargetsInFlight?.promise === remoteCall) {
          this.remoteTargetsInFlight = null
        }
        // Let the slow remote probe settle in the background and refresh the cache if it succeeds
        // and no invalidation event superseded it meanwhile.
        void remoteCall
          .then((late) => {
            if (this.remoteTargetsEpoch !== epoch) return
            if (late.ok && Array.isArray(late.data)) {
              this.applyRemoteTargets(late.data as BotHostTarget[], true)
            } else this.degradeCachedRemoteTargets(late)
          })
          .catch(() => {})
        return { targets: [selfTarget, ...this.remoteTargetsCache], remoteOk: false }
      }
    } else {
      remoteRes = await remoteCall
    }
    if (!remoteRes.ok || !Array.isArray(remoteRes.data)) {
      const remotes =
        this.remoteTargetsEpoch === epoch
          ? this.degradeCachedRemoteTargets(remoteRes)
          : this.remoteTargetsCache
      return { targets: [selfTarget, ...remotes], remoteOk: false }
    }
    if (this.remoteTargetsEpoch !== epoch) {
      const remotes =
        this.remoteTargetsCache.length > 0
          ? this.remoteTargetsCache
          : (remoteRes.data as BotHostTarget[])
      return { targets: [selfTarget, ...remotes], remoteOk: true }
    }
    const remotes = this.applyRemoteTargets(remoteRes.data as BotHostTarget[], true, {
      skipWaitingTrigger: options?.skipWaitingTrigger,
    })
    return { targets: [selfTarget, ...remotes], remoteOk: true }
  }

  /**
   * Lists the local Home Host and paired remote computers with registered projects, agents and load.
   * When `botId` is supplied, restricts the returned hosts and projects to those authorized for that Bot.
   */
  async listTargets(
    botId?: string,
    sessionId?: string,
    discoverOptions?: { skipRemote?: boolean; allowCached?: boolean; remoteTimeoutMs?: number },
  ): Promise<BotHostTarget[]> {
    const allTargets = await this.discoverAllTargets(discoverOptions)
    if (botId === undefined) return allTargets
    const bot = this.host.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return filterAuthorizedTargets(
      targetPolicy(bot),
      allTargets,
      this.host.getTemporaryGrants(bot.id, sessionId),
    )
  }

  /**
   * Lists a Bot's authorized targets together with a minimal unassigned paired host index
   * (host name/id/platform/online only -- zero projects, agents or load leaked).
   */
  async listTargetsForBot(
    botId: string,
    sessionId?: string,
    discoverOptions?: { skipRemote?: boolean; allowCached?: boolean; remoteTimeoutMs?: number },
  ): Promise<{
    bot: Bot
    authorized: BotHostTarget[]
    authorizedHosts: BotAuthorizedHost[]
    unassignedHosts: BotUnassignedHostIndex[]
    temporaryGrants: BotTemporaryGrant[]
  }> {
    const allTargets = await this.discoverAllTargets(discoverOptions)
    const bot = this.host.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const grants = this.host.getTemporaryGrants(bot.id, sessionId)
    return {
      bot,
      authorized: filterAuthorizedTargets(targetPolicy(bot), allTargets, grants),
      authorizedHosts: authorizedHostsFromGrants(bot.grants),
      unassignedHosts: listUnassignedHosts(targetPolicy(bot), allTargets, grants),
      temporaryGrants: grants,
    }
  }

  /** Checks dispatch authorization without side effects so BotTools can offer JIT authorization. */
  async checkDispatchTarget(params: {
    botId: string
    sessionId?: string
    targetHostId: string | null
    projectPath: string
  }): Promise<{ bot: Bot; allTargets: BotHostTarget[]; verdict: AuthorizedBotTargetResult }> {
    const allTargets = await this.discoverAllTargets()
    const bot = this.host.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    const grants = this.host.getTemporaryGrants(bot.id, params.sessionId)
    const verdict = await this.authorizeTarget(
      bot,
      params.targetHostId,
      params.projectPath,
      allTargets,
      grants,
    )
    if (!verdict.ok && verdict.code === 'host_not_found' && params.targetHostId !== null) {
      verdict.reason = this.missingReason(params.targetHostId)
    }
    return { bot, allTargets, verdict }
  }

  /**
   * A path on this computer as its projects hold it, through symlinks such as macOS's `/tmp`.
   * Walks up to the nearest existing ancestor when the leaf does not exist so symlinked parents
   * (including symlink escapes) are still exposed. Another computer's path stays as given.
   */
  private async canonicalTarget(targetHostId: string | null, projectPath: string): Promise<string> {
    const typed = projectPath.trim()
    if (targetHostId !== null) return typed
    // Resolve raw `..` segments through OS realpath first so a symlink followed by `..` cannot
    // collapse lexically before symlink resolution.
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(typed)) {
      try {
        const real = await realpath(typed)
        return await canonicalizePath(real, this.host.deps.platform, async (value) => value)
      } catch {
        // Fall through to ancestor walk below.
      }
    }
    try {
      return await canonicalizePath(typed, this.host.deps.platform, realpath)
    } catch {
      const p = this.host.deps.platform === 'win32' ? path.win32 : path.posix
      if (!isAbsoluteBotFolderPath(typed, this.host.deps.platform)) return typed
      let cur = p.resolve(typed)
      const tail: string[] = []
      while (true) {
        const parent = p.dirname(cur)
        if (parent === cur) return typed
        tail.unshift(p.basename(cur))
        cur = parent
        try {
          const realParent = await canonicalizePath(cur, this.host.deps.platform, realpath)
          return p.join(realParent, ...tail)
        } catch {
          // Keep walking up until an existing ancestor resolves.
        }
      }
    }
  }

  /** The path as typed and, when it differs, as this computer resolves it. */
  async targetPaths(targetHostId: string | null, projectPath: string): Promise<string[]> {
    const typed = projectPath.trim()
    const canonical = await this.canonicalTarget(targetHostId, typed)
    return canonical === typed ? [typed] : [canonical, typed]
  }

  /** Returns local root paths that may authorize a resolved `extra_folder` target on this host. */
  localExtraFolderAuthorizingRoots(
    bot: Bot,
    authorized: Extract<AuthorizedBotTargetResult, { ok: true }>,
    grants?: readonly BotTemporaryGrant[],
  ): string[] {
    const roots: string[] = []
    if (authorized.inheritedProjectPath) {
      roots.push(authorized.inheritedProjectPath)
    }
    if (authorized.folderAccess !== undefined || !authorized.inheritedProjectPath) {
      for (const grant of bot.grants) {
        if (grant.kind === 'folder' && grant.hostId === null) roots.push(grant.path)
      }
      for (const once of grants ?? []) {
        if (once.hostId === null && once.folderPaths?.length) {
          roots.push(...once.folderPaths)
        }
      }
    }
    return roots
  }

  /**
   * Returns remote grant root paths that must contain the resolved target path on the remote host
   * via realpath verification, or `undefined` when the target itself is an exact granted folder at
   * the full granted level (no subdirectory inheritance involved).
   */
  remoteAuthorizedRootsForTarget(
    bot: Bot,
    targetHostId: string,
    authorized: Extract<AuthorizedBotTargetResult, { ok: true }>,
    grantedLevel: BotGrantLevel | null,
    grants?: readonly BotTemporaryGrant[],
  ): string[] | undefined {
    if (authorized.source !== 'extra_folder') return undefined
    const platform = authorized.host.platform
    const targetPath = authorized.project.path
    const targetKey = normalizeBotProjectPath(targetPath, platform)
    const minRank = grantedLevel !== null ? grantLevelRank(grantedLevel) : 0
    const roots: string[] = []
    const seen = new Set<string>()
    const addRoot = (rootPath: string): void => {
      const trimmed = rootPath.trim()
      const key = normalizeBotProjectPath(trimmed, platform)
      if (!trimmed || !key || seen.has(key)) return
      seen.add(key)
      roots.push(trimmed)
    }

    if (authorized.inheritedProjectPath) {
      const projLevel = grantLevelForTarget(
        bot.grants,
        grants ?? [],
        { hostId: targetHostId, path: authorized.inheritedProjectPath, source: 'project' },
        platform,
      )
      if (grantedLevel === null || (projLevel !== null && grantLevelRank(projLevel) >= minRank)) {
        addRoot(authorized.inheritedProjectPath)
      }
    }

    let exactFolderMatch = false
    for (const grant of bot.grants) {
      if (grant.kind !== 'folder' || grant.hostId !== targetHostId) continue
      if (!isBotPathEqualOrInside(targetPath, grant.path, platform)) continue
      if (grantedLevel !== null && grantLevelRank(grant.level) < minRank) continue
      if (normalizeBotProjectPath(grant.path, platform) === targetKey) {
        exactFolderMatch = true
      }
      addRoot(grant.path)
    }
    for (const once of grants ?? []) {
      if (once.hostId !== targetHostId || !once.folderPaths?.length) continue
      const onceLevel = once.level ?? 'read'
      if (grantedLevel !== null && grantLevelRank(onceLevel) < minRank) continue
      for (const folderPath of once.folderPaths) {
        if (!isBotPathEqualOrInside(targetPath, folderPath, platform)) continue
        if (normalizeBotProjectPath(folderPath, platform) === targetKey) {
          exactFolderMatch = true
        }
        addRoot(folderPath)
      }
    }
    if (grantedLevel === null) {
      for (const entry of effectiveAuthorizedHosts(targetPolicy(bot))) {
        if (entry.hostId !== targetHostId) continue
        for (const folder of effectiveExtraFolders(entry)) {
          if (!isBotPathEqualOrInside(targetPath, folder.path, platform)) continue
          if (normalizeBotProjectPath(folder.path, platform) === targetKey) {
            exactFolderMatch = true
          }
          addRoot(folder.path)
        }
      }
    }

    if (exactFolderMatch) return undefined
    if (roots.length === 0 && authorized.inheritedProjectPath) {
      addRoot(authorized.inheritedProjectPath)
    }
    return roots.length > 0 ? roots : undefined
  }

  /** Whether a canonical local target path is contained within the canonical realpath of any root. */
  async isCanonicalPathContainedInRoots(
    canonicalTargetPath: string,
    roots: readonly string[],
    platform: Platform,
  ): Promise<boolean> {
    for (const root of roots) {
      const canonicalRoot = await this.canonicalTarget(null, root)
      if (isBotPathEqualOrInside(canonicalTargetPath, canonicalRoot, platform)) {
        return true
      }
    }
    return false
  }

  /**
   * Checks a target through symlinks first, as registered projects are kept, then as typed, as an
   * older grant may hold it; verifies canonical/realpath containment for local extra folders and
   * inherited project subdirectories so symlinks cannot escape an authorized root.
   */
  async authorizeTarget(
    bot: Bot,
    targetHostId: string | null,
    projectPath: string,
    allTargets: readonly BotHostTarget[],
    grants?: readonly BotTemporaryGrant[],
  ): Promise<AuthorizedBotTargetResult> {
    const rawTyped = projectPath.trim()
    const rawHasTraversal = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawTyped)
    const [first, ...rest] = await this.targetPaths(targetHostId, projectPath)
    const verdict = resolveAuthorizedTarget(
      targetPolicy(bot),
      targetHostId,
      first!,
      allTargets,
      grants,
    )
    if (verdict.ok) {
      if (rawHasTraversal && verdict.source === 'extra_folder') {
        return {
          ok: false,
          code: 'invalid_path',
          reason: `Project subdirectory "${rawTyped}" must not contain ".." traversal segments.`,
          host: verdict.host,
        }
      }
      if (verdict.source === 'extra_folder' && targetHostId === null) {
        const roots = this.localExtraFolderAuthorizingRoots(bot, verdict, grants)
        const contained = await this.isCanonicalPathContainedInRoots(
          first!,
          roots,
          verdict.host.platform,
        )
        if (!contained) {
          return {
            ok: false,
            code: 'dangerous_path',
            reason: `Path "${rawTyped}" resolves outside the authorized root via symlink.`,
            host: verdict.host,
          }
        }
      }
      return verdict
    }
    let symlinkEscapeHost: BotHostTarget | null = null
    for (const candidate of rest) {
      const typed = resolveAuthorizedTarget(
        targetPolicy(bot),
        targetHostId,
        candidate,
        allTargets,
        grants,
      )
      if (!typed.ok) continue
      if (typed.source === 'extra_folder' && targetHostId === null) {
        // Prevent symlink escapes out of a granted folder or authorized project while still
        // allowing legitimate symlinked roots and their subdirectories.
        const roots = this.localExtraFolderAuthorizingRoots(bot, typed, grants)
        const contained = await this.isCanonicalPathContainedInRoots(
          first!,
          roots,
          typed.host.platform,
        )
        if (!contained) {
          symlinkEscapeHost = typed.host
          continue
        }
      }
      return typed
    }
    if (symlinkEscapeHost) {
      return {
        ok: false,
        code: 'dangerous_path',
        reason: `Path "${projectPath.trim()}" resolves outside the authorized root via symlink.`,
        host: symlinkEscapeHost,
      }
    }
    // On this computer, if an already-canonical path (e.g. /private/var/...) is checked against a
    // local project or folder stored under a symlinked parent (/var/...), remap after verifying
    // canonical containment so queued/retried dispatches stay authorized.
    if (targetHostId === null) {
      const localHost = allTargets.find((host) => host.hostId === null)
      if (localHost) {
        const candidateRoots = new Set<string>()
        for (const proj of localHost.projects) candidateRoots.add(proj.path)
        for (const grant of bot.grants) {
          if ((grant.kind === 'project' || grant.kind === 'folder') && grant.hostId === null) {
            candidateRoots.add(grant.path)
          }
        }
        for (const once of grants ?? []) {
          if (once.hostId !== null) continue
          for (const p of once.projectPaths) candidateRoots.add(p)
          for (const p of once.folderPaths ?? []) candidateRoots.add(p)
        }
        const platform = localHost.platform
        const firstNorm = normalizeBotProjectPath(first!, platform)
        for (const rawRoot of candidateRoots) {
          const canonicalRoot = await this.canonicalTarget(null, rawRoot)
          const canonicalRootNorm = normalizeBotProjectPath(canonicalRoot, platform)
          const rawRootNorm = normalizeBotProjectPath(rawRoot, platform)
          if (!canonicalRootNorm || canonicalRootNorm === rawRootNorm) continue
          if (!isBotPathEqualOrInside(first!, canonicalRoot, platform)) continue
          const suffix = firstNorm.slice(canonicalRootNorm.length)
          const remapped = suffix ? `${rawRoot.replace(/[\\/]+$/, '')}${suffix}` : rawRoot
          const remappedVerdict = resolveAuthorizedTarget(
            targetPolicy(bot),
            null,
            remapped,
            allTargets,
            grants,
          )
          if (!remappedVerdict.ok) continue
          if (remappedVerdict.source === 'extra_folder') {
            const roots = this.localExtraFolderAuthorizingRoots(bot, remappedVerdict, grants)
            const contained = await this.isCanonicalPathContainedInRoots(first!, roots, platform)
            if (!contained) continue
          }
          return remappedVerdict
        }
      }
    }
    return verdict
  }

  /** Prepares the local UI authorization card draft for an unassigned host or project request. */
  async inspectTargetAccess(params: {
    botId: string
    sessionId: string
    hostId: string | null
    projectPath?: string | null
    reason: string
    /** Level the work needs; read-only when absent. */
    level?: BotGrantLevel
    /** A plain folder, checked to exist and be safe, asked for as a folder grant. */
    folder?: { path: string; name: string }
  }): Promise<
    | { kind: 'denied'; reason: string }
    | {
        kind: 'already_authorized'
        host: BotHostTarget
        projects: { path: string; name: string }[]
        level: BotGrantLevel
      }
    | { kind: 'ask'; card: BotTargetAccessCardDraft }
  > {
    const allTargets = await this.discoverAllTargets()
    const bot = this.host.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    const wanted = params.level ?? 'read'
    const host = allTargets.find((item) => item.hostId === params.hostId)
    if (!host) {
      return {
        kind: 'denied',
        reason:
          params.hostId === null
            ? 'Local Home Host target is unavailable.'
            : `Remote computer "${params.hostId}" is not a paired host.`,
      }
    }

    const grants = this.host.getTemporaryGrants(bot.id, params.sessionId)
    const enough = (level: BotGrantLevel | null) =>
      level !== null && grantLevelRank(level) >= grantLevelRank(wanted)

    if (params.folder) {
      const auth = await this.authorizeTarget(bot, host.hostId, params.folder.path, [host], grants)
      if (!auth.ok && auth.code === 'dangerous_path') {
        return { kind: 'denied', reason: auth.reason }
      }
      const had = auth.ok
        ? grantLevelForTarget(
            bot.grants,
            grants,
            {
              hostId: host.hostId,
              path: auth.project.path,
              source: auth.source,
              ...(auth.inheritedProjectPath
                ? { inheritedProjectPath: auth.inheritedProjectPath }
                : {}),
            },
            host.platform,
          )
        : null
      if (enough(had)) {
        return { kind: 'already_authorized', host, projects: [params.folder], level: had! }
      }
      return {
        kind: 'ask',
        card: {
          botId: bot.id,
          botName: bot.name,
          botHandle: bot.handle,
          hostId: host.hostId,
          hostName: host.name,
          platform: host.platform,
          online: host.online,
          alreadyAuthorizedHost: false,
          requestedProjectPath: params.folder.path,
          requestedProjectName: params.folder.name,
          requestedFolder: true,
          availableProjects: [],
          existingProjects: [],
          reason: params.reason.trim().slice(0, 500),
          level: wanted,
        },
      }
    }
    const authorizedList = filterAuthorizedTargets(targetPolicy(bot), [host], grants)
    const existingAuthorizedHost = authorizedList[0]
    const permanentEntry = authorizedHostsFromGrants(bot.grants).find(
      (h) => h.hostId === host.hostId,
    )
    const levelFor = (projectPath: string) =>
      grantLevelForTarget(
        bot.grants,
        grants,
        { hostId: host.hostId, path: projectPath, source: 'project' },
        host.platform,
      )

    // 计算当前主机整机授权（永久 computer 或临时 all_projects）达到的最高等级
    let computerLevel: BotGrantLevel | null = null
    for (const grant of bot.grants) {
      if (grant.kind !== 'computer' || grant.hostId !== host.hostId) continue
      if (computerLevel === null || grantLevelRank(grant.level) > grantLevelRank(computerLevel)) {
        computerLevel = grant.level
      }
    }
    for (const grant of grants) {
      if (grant.hostId !== host.hostId || grant.projectMode !== 'all_projects') continue
      const tempLevel = grant.level ?? 'read'
      if (computerLevel === null || grantLevelRank(tempLevel) > grantLevelRank(computerLevel)) {
        computerLevel = tempLevel
      }
    }
    const hasAllProjects = enough(computerLevel)

    const cleanReq = params.projectPath?.trim() || null
    let matchedRequested: { path: string; name: string } | null = null
    let matchedFolder: { path: string; name: string } | null = null
    if (cleanReq) {
      const wantKeys = (await this.targetPaths(host.hostId, cleanReq)).map((p) =>
        normalizeBotProjectPath(p, host.platform),
      )
      matchedRequested =
        wantKeys
          .map((key) =>
            host.projects.find((proj) => normalizeBotProjectPath(proj.path, host.platform) === key),
          )
          .find((proj) => proj !== undefined) ??
        host.projects.find(
          (proj) =>
            proj.name.toLowerCase() === cleanReq.toLowerCase() ||
            botProjectBasename(proj.path, host.platform).toLowerCase() === cleanReq.toLowerCase(),
        ) ??
        null

      if (!matchedRequested) {
        // 未命中注册项目时，检查是否命中已授权的普通文件夹，确保低等级文件夹可正常发起升级卡片
        const folderCandidates: { path: string; name: string }[] = []
        for (const grant of bot.grants) {
          if (grant.kind !== 'folder' || grant.hostId !== host.hostId) continue
          folderCandidates.push({
            path: grant.path,
            name: grant.name || botProjectBasename(grant.path, host.platform),
          })
        }
        for (const grant of grants) {
          if (grant.hostId !== host.hostId) continue
          for (const folderPath of grant.folderPaths ?? []) {
            folderCandidates.push({
              path: folderPath,
              name: botProjectBasename(folderPath, host.platform),
            })
          }
        }
        matchedFolder =
          wantKeys
            .map((key) =>
              folderCandidates.find(
                (item) => normalizeBotProjectPath(item.path, host.platform) === key,
              ),
            )
            .find((item) => item !== undefined) ??
          wantKeys
            .map((key) =>
              folderCandidates.find((item) =>
                isBotPathEqualOrInside(key, item.path, host.platform),
              ),
            )
            .find((item) => item !== undefined) ??
          folderCandidates.find(
            (item) =>
              item.name.toLowerCase() === cleanReq.toLowerCase() ||
              botProjectBasename(item.path, host.platform).toLowerCase() === cleanReq.toLowerCase(),
          ) ??
          null
      }
    }

    if (matchedFolder) {
      const had = grantLevelForTarget(
        bot.grants,
        grants,
        { hostId: host.hostId, path: matchedFolder.path, source: 'extra_folder' },
        host.platform,
      )
      if (enough(had)) {
        return { kind: 'already_authorized', host, projects: [matchedFolder], level: had! }
      }
      return {
        kind: 'ask',
        card: {
          botId: bot.id,
          botName: bot.name,
          botHandle: bot.handle,
          hostId: host.hostId,
          hostName: host.name,
          platform: host.platform,
          online: host.online,
          alreadyAuthorizedHost: Boolean(permanentEntry || existingAuthorizedHost),
          requestedProjectPath: matchedFolder.path,
          requestedProjectName: matchedFolder.name,
          requestedFolder: true,
          availableProjects: [],
          existingProjects: [],
          reason: params.reason.trim().slice(0, 500),
          level: wanted,
        },
      }
    }

    // 显式指定了未注册路径时，整机授权并不覆盖普通文件夹；若目标为安全存在的普通文件夹则走文件夹授权卡片
    if (cleanReq && !matchedRequested && (host.hostId === null || hostReachable(host))) {
      const preAuth = await this.authorizeTarget(bot, host.hostId, cleanReq, [host], grants)
      if (!preAuth.ok && preAuth.code === 'dangerous_path') {
        return { kind: 'denied', reason: preAuth.reason }
      }
      const folderCheck = await this.checkFolder({ hostId: host.hostId, path: cleanReq })
      if (folderCheck.ok) {
        const checkedFolder = { path: folderCheck.path, name: folderCheck.name }
        if (
          host.hostId !== null &&
          preAuth.ok &&
          preAuth.source === 'extra_folder' &&
          normalizeBotProjectPath(checkedFolder.path, host.platform) !==
            normalizeBotProjectPath(cleanReq, host.platform)
        ) {
          const rawPreGranted = grantLevelForTarget(
            bot.grants,
            grants,
            {
              hostId: host.hostId,
              path: preAuth.project.path,
              source: preAuth.source,
              ...(preAuth.inheritedProjectPath
                ? { inheritedProjectPath: preAuth.inheritedProjectPath }
                : {}),
            },
            host.platform,
          )
          const remoteRoots = this.remoteAuthorizedRootsForTarget(
            bot,
            host.hostId,
            preAuth,
            rawPreGranted,
            grants,
          )
          if (remoteRoots && remoteRoots.length > 0) {
            let contained = remoteRoots.some((root) =>
              isBotPathEqualOrInside(checkedFolder.path, root, host.platform),
            )
            if (!contained) {
              for (const root of remoteRoots) {
                const rootCheck = await this.checkFolder({ hostId: host.hostId, path: root })
                if (
                  rootCheck.ok &&
                  isBotPathEqualOrInside(checkedFolder.path, rootCheck.path, host.platform)
                ) {
                  contained = true
                  break
                }
              }
            }
            if (!contained) {
              return {
                kind: 'denied',
                reason: `Path "${cleanReq}" resolves outside the authorized root via symlink.`,
              }
            }
          }
        }
        const folderAuth = preAuth.ok
          ? preAuth
          : await this.authorizeTarget(bot, host.hostId, checkedFolder.path, [host], grants)
        if (!folderAuth.ok && folderAuth.code === 'dangerous_path') {
          return { kind: 'denied', reason: folderAuth.reason }
        }
        const had = folderAuth.ok
          ? grantLevelForTarget(
              bot.grants,
              grants,
              {
                hostId: host.hostId,
                path: folderAuth.project.path,
                source: folderAuth.source,
                ...(folderAuth.inheritedProjectPath
                  ? { inheritedProjectPath: folderAuth.inheritedProjectPath }
                  : {}),
              },
              host.platform,
            )
          : null
        if (enough(had)) {
          return { kind: 'already_authorized', host, projects: [checkedFolder], level: had! }
        }
        return {
          kind: 'ask',
          card: {
            botId: bot.id,
            botName: bot.name,
            botHandle: bot.handle,
            hostId: host.hostId,
            hostName: host.name,
            platform: host.platform,
            online: host.online,
            alreadyAuthorizedHost: Boolean(permanentEntry || existingAuthorizedHost),
            requestedProjectPath: checkedFolder.path,
            requestedProjectName: checkedFolder.name,
            requestedFolder: true,
            availableProjects: [],
            existingProjects: [],
            reason: params.reason.trim().slice(0, 500),
            level: wanted,
          },
        }
      }
      if (hasAllProjects) {
        return { kind: 'denied', reason: folderCheck.reason }
      }
    }

    if (hasAllProjects) {
      const grantedLevel = matchedRequested
        ? (levelFor(matchedRequested.path) ?? computerLevel!)
        : computerLevel!
      return {
        kind: 'already_authorized',
        host,
        projects: [...host.projects],
        level: grantedLevel,
      }
    }

    if (matchedRequested) {
      const currentLevel = levelFor(matchedRequested.path)
      if (enough(currentLevel)) {
        const qualifiedProjects = existingAuthorizedHost
          ? existingAuthorizedHost.projects.filter((p) => enough(levelFor(p.path)))
          : [matchedRequested]
        return {
          kind: 'already_authorized',
          host: existingAuthorizedHost ?? host,
          projects: qualifiedProjects.length > 0 ? qualifiedProjects : [matchedRequested],
          level: currentLevel!,
        }
      }
    }

    // 仅将当前授权等级已满足本次请求等级的项目标为已授权，
    // 低等级项目保持可选状态，确保用户在卡片中可以勾选并升级其权限。
    const existingProjects = existingAuthorizedHost
      ? existingAuthorizedHost.projects.filter((p) => enough(levelFor(p.path))).map((p) => p.path)
      : []
    const existingFolderGrantLevel = matchedRequested
      ? await this.exactFolderGrantLevel(bot, host, matchedRequested.path)
      : undefined

    return {
      kind: 'ask',
      card: {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        hostId: host.hostId,
        hostName: host.name,
        platform: host.platform,
        online: host.online,
        alreadyAuthorizedHost: Boolean(permanentEntry || existingAuthorizedHost),
        requestedProjectPath: matchedRequested?.path ?? null,
        requestedProjectName: matchedRequested?.name ?? null,
        ...(existingFolderGrantLevel ? { existingFolderGrantLevel } : {}),
        availableProjects: host.projects.map((p) => ({ path: p.path, name: p.name })),
        existingProjects,
        reason: params.reason.trim().slice(0, 500),
        level: wanted,
      },
    }
  }

  /**
   * Returns the highest permanent `folder` grant level on `host` whose normalized path (or local
   * realpath) exactly equals `projectPath`. Parent-directory grants never match.
   */
  private async exactFolderGrantLevel(
    bot: Bot,
    host: BotHostTarget,
    projectPath: string,
  ): Promise<BotGrantLevel | undefined> {
    const targetKeys = new Set(
      (await this.targetPaths(host.hostId, projectPath))
        .map((p) => normalizeBotProjectPath(p, host.platform))
        .filter((k) => k.length > 0),
    )
    if (targetKeys.size === 0) return undefined
    let matched: BotGrantLevel | undefined
    for (const grant of bot.grants) {
      if (grant.kind !== 'folder' || grant.hostId !== host.hostId) continue
      const grantKeys = (await this.targetPaths(host.hostId, grant.path))
        .map((p) => normalizeBotProjectPath(p, host.platform))
        .filter((k) => k.length > 0)
      if (!grantKeys.some((k) => targetKeys.has(k))) continue
      if (matched === undefined || grantLevelRank(grant.level) > grantLevelRank(matched)) {
        matched = grant.level
      }
    }
    return matched
  }

  /**
   * Validates a local folder path for explicit user-confirmed sidebar project registration
   * (`register_project`); the tool applies it directly only in Full access and Auto.
   */
  async inspectRegisterProject(params: {
    botId: string
    path: string
    reason: string
    level?: BotGrantLevel
  }): Promise<
    | { kind: 'denied'; reason: string }
    | { kind: 'already_registered'; project: Project }
    | { kind: 'ask'; card: BotTargetAccessCardDraft }
  > {
    await this.host.load()
    const bot = this.host.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    const raw = params.path.trim()
    if (!raw || raw.includes('\0')) {
      return { kind: 'denied', reason: 'A valid absolute local folder path is required.' }
    }
    if (raw.split(/[/\\]+/).some((segment) => segment === '..')) {
      return {
        kind: 'denied',
        reason: 'Path traversal segments ("..") are not allowed when registering a project.',
      }
    }
    const platform = this.host.deps.platform
    const isAbs =
      platform === 'win32'
        ? /^[a-zA-Z]:[\\/]/.test(raw) || /^\\\\[^\\]+\\[^\\]+/.test(raw)
        : raw.startsWith('/')
    if (!isAbs && !isHomeRelativeBotFolderPath(raw, platform)) {
      return {
        kind: 'denied',
        reason: 'An absolute local folder path (or ~/... path) is required to register a project.',
      }
    }

    const folderCheck = await this.checkFolder({ hostId: null, path: raw })
    if (!folderCheck.ok) {
      return { kind: 'denied', reason: folderCheck.reason }
    }

    const wantKey = normalizeBotProjectPath(folderCheck.path, platform)
    for (const proj of this.host.deps.projects()) {
      if (normalizeBotProjectPath(proj.path, platform) === wantKey) {
        await this.reconcileRegisteredProjects([proj])
        return { kind: 'already_registered', project: proj }
      }
      const canonicalProj = await realpath(proj.path).catch(() => null)
      if (canonicalProj && normalizeBotProjectPath(canonicalProj, platform) === wantKey) {
        await this.reconcileRegisteredProjects([proj])
        return { kind: 'already_registered', project: proj }
      }
    }

    const localHost = (await this.discoverAllTargets({ allowCached: true })).find(
      (target) => target.hostId === null,
    )
    const hostName = localHost?.name ?? (this.host.deps.hostName().trim() || os.hostname())
    const computerGrant = bot.grants.find(
      (grant): grant is Extract<BotGrant, { kind: 'computer' }> =>
        grant.kind === 'computer' && grant.hostId === null,
    )
    const existingPermanent =
      targetPolicy(bot).authorizedHosts?.some((h) => h.hostId === null) ?? false
    const wanted = params.level ?? computerGrant?.level ?? 'read'

    return {
      kind: 'ask',
      card: {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        hostId: null,
        hostName,
        platform,
        online: true,
        alreadyAuthorizedHost: existingPermanent,
        requestedProjectPath: folderCheck.path,
        requestedProjectName: folderCheck.name,
        requestedFolder: true,
        registerProjectOnly: true,
        availableProjects: [],
        existingProjects: [],
        reason: params.reason.trim().slice(0, 500),
        level: wanted,
      },
    }
  }

  /**
   * Validates one or more local project paths for explicit user-confirmed sidebar project
   * unregistration (`unregister_project`). Never auto-unregisters, never touches files on disk,
   * and never deletes existing session history.
   */
  async inspectUnregisterProjects(params: {
    botId: string
    paths: readonly string[]
    reason: string
    cleanupGrants?: boolean
  }): Promise<
    | { kind: 'denied'; reason: string }
    | { kind: 'not_registered'; missingPaths: string[] }
    | { kind: 'ask'; card: BotTargetAccessCardDraft; notRegistered: string[] }
  > {
    await this.host.load()
    const bot = this.host.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    if (!this.host.deps.removeProject) {
      return {
        kind: 'denied',
        reason: 'Unregistering sidebar projects is unavailable on this host.',
      }
    }
    if (params.paths.length === 0) {
      return { kind: 'denied', reason: 'At least one local project path is required.' }
    }

    const platform = this.host.deps.platform
    const homeDir = this.homeDir()
    const candidates: Array<{ raw: string; expanded: string }> = []
    for (const item of params.paths) {
      const raw = item.trim()
      if (!raw || raw.includes('\0')) {
        return { kind: 'denied', reason: 'A valid absolute local project path is required.' }
      }
      if (raw.split(/[/\\]+/).some((segment) => segment === '..')) {
        return {
          kind: 'denied',
          reason: 'Path traversal segments ("..") are not allowed when unregistering a project.',
        }
      }
      const isAbs =
        platform === 'win32'
          ? /^[a-zA-Z]:[\\/]/.test(raw) || /^\\\\[^\\]+\\[^\\]+/.test(raw)
          : raw.startsWith('/')
      if (!isAbs && !isHomeRelativeBotFolderPath(raw, platform)) {
        return {
          kind: 'denied',
          reason:
            'An absolute local project path (or ~/... path) is required to unregister a project.',
        }
      }
      const expanded = isHomeRelativeBotFolderPath(raw, platform)
        ? `${homeDir}${raw.slice(1)}`
        : raw
      candidates.push({ raw, expanded })
    }

    const registeredByKey = new Map<string, Project>()
    for (const proj of this.host.deps.projects()) {
      const directKey = normalizeBotProjectPath(proj.path, platform)
      if (directKey && !registeredByKey.has(directKey)) {
        registeredByKey.set(directKey, proj)
      }
      const canonicalProj = await realpath(proj.path).catch(() => null)
      if (canonicalProj) {
        const canonicalKey = normalizeBotProjectPath(canonicalProj, platform)
        if (canonicalKey && !registeredByKey.has(canonicalKey)) {
          registeredByKey.set(canonicalKey, proj)
        }
      }
    }

    const staleGrantByKey = new Map<string, { path: string; name: string }>()
    if (params.cleanupGrants !== false) {
      for (const grant of bot.grants) {
        if (grant.kind !== 'project' || grant.hostId !== null) continue
        const target = {
          path: grant.path,
          name: grant.name?.trim() || path.basename(grant.path) || grant.path,
        }
        for (const candidatePath of await this.targetPaths(null, grant.path)) {
          const key = normalizeBotProjectPath(candidatePath, platform)
          if (key && !staleGrantByKey.has(key)) {
            staleGrantByKey.set(key, target)
          }
        }
      }
    }

    const matched: { path: string; name: string }[] = []
    const matchedKeys = new Set<string>()
    const notRegistered: string[] = []
    const seenMissing = new Set<string>()
    for (const { raw, expanded } of candidates) {
      const directKey = normalizeBotProjectPath(expanded, platform)
      let canonicalKey = ''
      let found: { path: string; name: string } | undefined = directKey
        ? registeredByKey.get(directKey)
        : undefined
      if (!found) {
        const canonical = await realpath(expanded).catch(() => null)
        if (canonical) {
          canonicalKey = normalizeBotProjectPath(canonical, platform)
          if (canonicalKey) found = registeredByKey.get(canonicalKey)
        }
      }
      if (!found && staleGrantByKey.size > 0) {
        found =
          (directKey ? staleGrantByKey.get(directKey) : undefined) ??
          (canonicalKey ? staleGrantByKey.get(canonicalKey) : undefined)
      }
      if (found) {
        const key = normalizeBotProjectPath(found.path, platform)
        if (!matchedKeys.has(key)) {
          matchedKeys.add(key)
          matched.push({ path: found.path, name: found.name })
        }
      } else if (!seenMissing.has(raw)) {
        seenMissing.add(raw)
        notRegistered.push(raw)
      }
    }

    if (matched.length === 0) {
      return { kind: 'not_registered', missingPaths: notRegistered }
    }

    const localHost = (await this.discoverAllTargets({ allowCached: true })).find(
      (target) => target.hostId === null,
    )
    const hostName = localHost?.name ?? (this.host.deps.hostName().trim() || os.hostname())
    const existingPermanent =
      targetPolicy(bot).authorizedHosts?.some((h) => h.hostId === null) ?? false
    const single = matched.length === 1 ? matched[0]! : null

    return {
      kind: 'ask',
      card: {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        hostId: null,
        hostName,
        platform,
        online: true,
        alreadyAuthorizedHost: existingPermanent,
        requestedProjectPath: single ? single.path : null,
        requestedProjectName: single ? single.name : null,
        unregisterProjectOnly: true,
        availableProjects: matched,
        existingProjects: [],
        reason: params.reason.trim().slice(0, 500),
      },
      notRegistered,
    }
  }

  /**
   * Unregisters user-confirmed local sidebar projects without deleting disk directories or
   * existing session history, and optionally removes matching standalone local `project` grants
   * on the requesting Bot (never altering `computer`, `folder`, remote, or peer Bots' grants).
   */
  async applyUnregisterProjects(params: {
    botId: string
    projectPaths: readonly string[]
    cleanupGrants?: boolean
  }): Promise<{
    hostName: string
    removedProjects: { path: string; name: string }[]
    alreadyGone: string[]
    removedGrantCount: number
  }> {
    await this.host.load()
    const bot = this.host.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    if (!this.host.deps.removeProject) {
      throw new HostError(
        'unavailable',
        'Unregistering sidebar projects is unavailable on this host.',
      )
    }

    const platform = this.host.deps.platform
    const localHost = (await this.discoverAllTargets({ allowCached: true })).find(
      (target) => target.hostId === null,
    )
    const hostName = localHost?.name ?? (this.host.deps.hostName().trim() || os.hostname())

    const registeredByKey = new Map<string, Project>()
    for (const proj of this.host.deps.projects()) {
      const directKey = normalizeBotProjectPath(proj.path, platform)
      if (directKey && !registeredByKey.has(directKey)) {
        registeredByKey.set(directKey, proj)
      }
      const canonicalProj = await realpath(proj.path).catch(() => null)
      if (canonicalProj) {
        const canonicalKey = normalizeBotProjectPath(canonicalProj, platform)
        if (canonicalKey && !registeredByKey.has(canonicalKey)) {
          registeredByKey.set(canonicalKey, proj)
        }
      }
    }

    const removedProjects: { path: string; name: string }[] = []
    const alreadyGone: string[] = []
    const cleanupKeys = new Set<string>()
    const handledKeys = new Set<string>()

    for (const raw of params.projectPaths) {
      const directKey = normalizeBotProjectPath(raw, platform)
      let canonicalKey = ''
      let found = directKey ? registeredByKey.get(directKey) : undefined
      if (!found) {
        const canonical = await realpath(raw).catch(() => null)
        if (canonical) {
          canonicalKey = normalizeBotProjectPath(canonical, platform)
          if (canonicalKey) found = registeredByKey.get(canonicalKey)
        }
      }
      if (!found) {
        const trimmed = raw.trim()
        const isSafeAbs =
          trimmed.length > 0 &&
          !trimmed.includes('\0') &&
          !trimmed.split(/[/\\]+/).some((segment) => segment === '..') &&
          (platform === 'win32'
            ? /^[a-zA-Z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed)
            : trimmed.startsWith('/'))
        const dedupeKey = canonicalKey || directKey
        if (dedupeKey && !handledKeys.has(dedupeKey)) {
          handledKeys.add(dedupeKey)
          if (directKey) handledKeys.add(directKey)
          alreadyGone.push(raw)
          // Retry after a failed grant write still cleans up grants for confirmed paths.
          if (isSafeAbs) {
            if (directKey) cleanupKeys.add(directKey)
            if (canonicalKey) cleanupKeys.add(canonicalKey)
            for (const p of await this.targetPaths(null, trimmed)) {
              const key = normalizeBotProjectPath(p, platform)
              if (key) {
                handledKeys.add(key)
                cleanupKeys.add(key)
              }
            }
          }
        }
        continue
      }
      const primaryKey = normalizeBotProjectPath(found.path, platform)
      if (handledKeys.has(primaryKey)) continue
      handledKeys.add(primaryKey)

      const pathKeys = (await this.targetPaths(null, found.path))
        .map((p) => normalizeBotProjectPath(p, platform))
        .filter((k) => k.length > 0)
      const removed = await this.host.deps.removeProject(found.path)
      if (removed) {
        removedProjects.push({ path: found.path, name: found.name })
      } else {
        alreadyGone.push(found.path)
      }
      if (primaryKey) cleanupKeys.add(primaryKey)
      for (const k of pathKeys) cleanupKeys.add(k)
    }

    let removedGrantCount = 0
    if (params.cleanupGrants !== false && cleanupKeys.size > 0) {
      let nextBot: Bot | null = null
      await this.host.writeBot(bot.id, async () => {
        const current = this.host.bots.get(bot.id) ?? bot
        const kept: BotGrant[] = []
        for (const grant of current.grants) {
          if (grant.kind === 'project' && grant.hostId === null) {
            const grantKeys = (await this.targetPaths(null, grant.path))
              .map((p) => normalizeBotProjectPath(p, platform))
              .filter((k) => k.length > 0)
            if (grantKeys.some((k) => cleanupKeys.has(k))) {
              removedGrantCount++
              continue
            }
          }
          kept.push(grant)
        }
        if (removedGrantCount > 0) {
          nextBot = {
            ...current,
            grants: normalizeBotGrants(kept),
            updatedAt: this.host.now(),
          }
          await this.host.storage.saveBotConfig(nextBot)
          this.host.bots.set(current.id, nextBot)
        }
      })
      if (nextBot !== null) {
        const changed: Bot = nextBot
        for (const sessionId of this.host.openChatSessions(changed)) {
          this.host.deps.sessions.markBotContextDirty?.(sessionId)
        }
        await this.host.emitBotChanged(changed)
      }
    }

    return {
      hostName,
      removedProjects,
      alreadyGone,
      removedGrantCount,
    }
  }

  /** Applies an approved "allow_once" (ephemeral) or "allow_permanent" (persisted) target grant. */
  async applyTargetAccessGrant(params: {
    botId: string
    sessionId: string
    hostId: string | null
    decision: 'allow_once' | 'allow_permanent'
    projectMode: BotHostProjectMode
    projectPaths: string[]
    /** Level the user allowed; read-only when absent. */
    level?: BotGrantLevel
    /** "Just this once" for one dispatch the caller makes next, so nothing is kept. */
    oneDispatch?: boolean
    /** The plain folder the card asked for; the grant is that folder alone. */
    folder?: { path: string; name: string }
    /** True when the user explicitly chose "Add as project & allow" on an unregistered local folder. */
    registerProject?: boolean
  }): Promise<{
    host: BotHostTarget
    projectMode: BotHostProjectMode
    unlockedProjects: { path: string; name: string }[]
    level: BotGrantLevel
    promotedProject?: boolean
  }> {
    // The grants this adds are kept as read or write; this run stays within the level asked.
    const level = params.level ?? 'read'
    const allTargets = await this.discoverAllTargets()
    const bot = this.host.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    const host = allTargets.find((item) => item.hostId === params.hostId)
    if (!host) {
      throw notFound(
        params.hostId === null
          ? 'Local Home Host target is unavailable.'
          : `Remote computer "${params.hostId}" is not a paired host.`,
      )
    }
    if (params.folder) {
      if (params.registerProject) {
        if (params.decision !== 'allow_permanent' || host.hostId !== null) {
          throw invalidParams('Only an unregistered local folder can be added as a project.')
        }
        return this.promoteFolderToProjectAndGrant(bot, host, params.folder, level)
      }
      await this.applyFolderGrant(bot, host, params.folder, level, params)
      return {
        host,
        projectMode: 'selected_projects',
        unlockedProjects: [params.folder],
        level,
      }
    }
    if (params.registerProject) {
      throw invalidParams('Only an unregistered local folder can be added as a project.')
    }

    let unlockedProjects: { path: string; name: string }[]
    if (params.projectMode === 'all_projects') {
      unlockedProjects = [...host.projects]
    } else {
      const wanted = await Promise.all(
        params.projectPaths.map((p) => this.targetPaths(host.hostId, p)),
      )
      const wantKeys = new Set(
        wanted
          .flat()
          .map((p) => normalizeBotProjectPath(p, host.platform))
          .filter((k) => k.length > 0),
      )
      unlockedProjects = host.projects.filter((proj) =>
        wantKeys.has(normalizeBotProjectPath(proj.path, host.platform)),
      )
      if (unlockedProjects.length === 0) {
        throw invalidParams('Select at least one registered project to authorize.')
      }
    }

    let effectiveLevel = level
    if (params.decision === 'allow_permanent') {
      const added: Extract<BotGrant, { kind: 'computer' | 'project' | 'folder' }>[] =
        params.projectMode === 'all_projects'
          ? [{ kind: 'computer', hostId: host.hostId, hostName: host.name, level }]
          : unlockedProjects.map((p) => ({
              kind: 'project' as const,
              hostId: host.hostId,
              hostName: host.name,
              path: p.path,
              name: p.name,
              level,
            }))
      const pathKeysCache = new Map<string, Set<string>>()
      const keysFor = async (p: string): Promise<Set<string>> => {
        const cached = pathKeysCache.get(p)
        if (cached) return cached
        const candidates = await this.targetPaths(host.hostId, p)
        const set = new Set(
          candidates
            .map((c) => normalizeBotProjectPath(c, host.platform))
            .filter((k) => k.length > 0),
        )
        pathKeysCache.set(p, set)
        return set
      }
      const setsIntersect = (a: Set<string>, b: Set<string>): boolean => {
        for (const item of a) if (b.has(item)) return true
        return false
      }
      let nextBot: Bot | null = null
      await this.host.writeBot(bot.id, async () => {
        const current = this.host.bots.get(bot.id) ?? bot
        // Never lower an existing grant level, and remove duplicate same-path project/folder
        // entries using platform-aware normalization (plus local realpath resolution).
        const replaced = new Set<BotGrant>()
        const extraGrants: BotGrant[] = []
        const raised: BotGrant[] = []
        for (const grant of added) {
          const matchedOld: BotGrant[] = []
          if (grant.kind === 'computer') {
            for (const g of current.grants) {
              if (g.kind === 'computer' && g.hostId === host.hostId) matchedOld.push(g)
            }
          } else if (grant.kind === 'project') {
            const targetKeys = await keysFor(grant.path)
            for (const g of current.grants) {
              if ((g.kind !== 'project' && g.kind !== 'folder') || g.hostId !== host.hostId) {
                continue
              }
              if (setsIntersect(targetKeys, await keysFor(g.path))) matchedOld.push(g)
            }
          }
          let highest = level
          for (const old of matchedOld) {
            replaced.add(old)
            if (isBotPlaceGrant(old) && grantLevelRank(old.level) > grantLevelRank(highest)) {
              highest = old.level
            }
          }
          const effective = highest !== level ? { ...grant, level: highest } : grant
          raised.push(effective)

          // When granting whole-computer project access, also clean up stale folder grants that
          // match a registered project on that host (promoting higher-level ones to project to
          // avoid downgrade).
          if (effective.kind === 'computer' && host.projects.length > 0) {
            const projectByKey = new Map<string, { path: string; name: string }>()
            for (const proj of host.projects) {
              for (const key of await keysFor(proj.path)) {
                if (!projectByKey.has(key)) projectByKey.set(key, proj)
              }
            }
            for (const g of current.grants) {
              if (g.kind !== 'folder' || g.hostId !== host.hostId || replaced.has(g)) continue
              let matchedProj: { path: string; name: string } | undefined
              for (const key of await keysFor(g.path)) {
                matchedProj = projectByKey.get(key)
                if (matchedProj) break
              }
              if (!matchedProj) continue
              replaced.add(g)
              if (grantLevelRank(g.level) > grantLevelRank(effective.level)) {
                extraGrants.push({
                  kind: 'project',
                  hostId: host.hostId,
                  hostName: host.name,
                  path: matchedProj.path,
                  name: matchedProj.name,
                  level: g.level,
                })
              }
            }
          }
        }
        if (raised.length === 1 && isBotPlaceGrant(raised[0]!)) {
          effectiveLevel = raised[0]!.level
        }
        const next: Bot = {
          ...current,
          grants: normalizeBotGrants([
            ...current.grants.filter((g) => !replaced.has(g)),
            ...raised,
            ...extraGrants,
          ]),
          updatedAt: this.host.now(),
        }
        await this.host.storage.saveBotConfig(next)
        this.host.bots.set(bot.id, next)
        nextBot = next
      })
      if (nextBot !== null) {
        const changed: Bot = nextBot
        for (const sessionId of this.host.openChatSessions(changed)) {
          this.host.deps.sessions.markBotContextDirty?.(sessionId)
        }
        await this.host.emitBotChanged(changed)
      }
    } else if (!params.oneDispatch) {
      const key = this.host.temporaryGrantKey(bot.id, params.sessionId)
      const prev = this.host.temporaryGrants.get(key) ?? []
      this.host.temporaryGrants.set(key, [
        ...prev,
        {
          hostId: host.hostId,
          projectMode: params.projectMode,
          projectPaths:
            params.projectMode === 'all_projects' ? [] : unlockedProjects.map((p) => p.path),
          level,
        },
      ])
      this.host.deps.sessions.markBotContextDirty?.(params.sessionId)
    }

    return {
      host,
      projectMode: params.projectMode,
      unlockedProjects,
      level: effectiveLevel,
    }
  }

  /**
   * Registers an explicitly user-confirmed local folder as a sidebar project and either inherits
   * an existing local `computer` grant or upserts a `project` grant (never lowering an existing
   * grant's level and removing any redundant `folder` grant for the promoted path).
   */
  private async promoteFolderToProjectAndGrant(
    bot: Bot,
    host: BotHostTarget,
    folder: { path: string; name: string },
    level: BotGrantLevel,
  ): Promise<{
    host: BotHostTarget
    projectMode: BotHostProjectMode
    unlockedProjects: { path: string; name: string }[]
    level: BotGrantLevel
    promotedProject: true
  }> {
    if (!this.host.deps.addProject) {
      throw new HostError(
        'unavailable',
        'Registering sidebar projects is unavailable on this host.',
      )
    }
    const checked = await this.checkFolder({ hostId: null, path: folder.path })
    if (!checked.ok) {
      throw invalidParams(checked.reason)
    }
    const project = await this.host.deps.addProject(checked.path)
    const targetPaths = await Promise.all(
      [folder.path, checked.path, project.path].map((p) => this.targetPaths(null, p)),
    )
    const targetKeys = new Set(
      targetPaths
        .flat()
        .map((p) => normalizeBotProjectPath(p, host.platform))
        .filter((k) => k.length > 0),
    )
    const matchesTarget = async (p: string): Promise<boolean> => {
      const candidates = await this.targetPaths(null, p)
      return candidates.some((c) => targetKeys.has(normalizeBotProjectPath(c, host.platform)))
    }

    let effectiveLevel: BotGrantLevel = level
    let nextBot: Bot = bot
    await this.host.writeBot(bot.id, async () => {
      const current = this.host.bots.get(bot.id) ?? bot
      const oldFolders: Extract<BotGrant, { kind: 'project' | 'folder' }>[] = []
      const oldProjects: Extract<BotGrant, { kind: 'project' | 'folder' }>[] = []
      for (const g of current.grants) {
        if (g.kind === 'folder' && g.hostId === null && (await matchesTarget(g.path))) {
          oldFolders.push(g)
        } else if (g.kind === 'project' && g.hostId === null && (await matchesTarget(g.path))) {
          oldProjects.push(g)
        }
      }
      effectiveLevel = level
      for (const old of [...oldFolders, ...oldProjects]) {
        if (grantLevelRank(old.level) > grantLevelRank(effectiveLevel)) {
          effectiveLevel = old.level
        }
      }
      const computerGrant = current.grants.find(
        (g): g is Extract<BotGrant, { kind: 'computer' }> =>
          g.kind === 'computer' && g.hostId === null,
      )
      const inheritedByComputer =
        computerGrant !== undefined &&
        grantLevelRank(computerGrant.level) >= grantLevelRank(effectiveLevel)

      const removed = new Set<BotGrant>([...oldFolders, ...oldProjects])
      let nextGrants: BotGrant[]
      let grantsChanged = false
      if (inheritedByComputer) {
        // Host-level computer grant already covers this newly registered project; only drop stale folder grants.
        const onlyFolders = new Set<BotGrant>(oldFolders)
        if (onlyFolders.size > 0) {
          nextGrants = normalizeBotGrants(current.grants.filter((g) => !onlyFolders.has(g)))
          grantsChanged = true
        } else {
          nextGrants = current.grants
        }
        effectiveLevel = computerGrant.level
      } else {
        const projectGrant: BotGrant = {
          kind: 'project',
          hostId: null,
          hostName: host.name,
          path: project.path,
          name: project.name,
          level: effectiveLevel,
        }
        nextGrants = normalizeBotGrants([
          ...current.grants.filter((g) => !removed.has(g)),
          projectGrant,
        ])
        grantsChanged = true
      }

      nextBot = current
      if (grantsChanged) {
        nextBot = { ...current, grants: nextGrants, updatedAt: this.host.now() }
        await this.host.storage.saveBotConfig(nextBot)
        this.host.bots.set(current.id, nextBot)
      }
    })
    for (const sessionId of this.host.openChatSessions(nextBot)) {
      this.host.deps.sessions.markBotContextDirty?.(sessionId)
    }
    await this.host.emitBotChanged(nextBot)
    await this.reconcileRegisteredProjects([project], { excludeBotId: nextBot.id })

    const updatedHost: BotHostTarget = {
      ...host,
      projects: host.projects.some(
        (p) =>
          normalizeBotProjectPath(p.path, host.platform) ===
          normalizeBotProjectPath(project.path, host.platform),
      )
        ? host.projects
        : [...host.projects, toHostTargetProject(project, host.platform)],
    }
    return {
      host: updatedHost,
      projectMode: 'selected_projects',
      unlockedProjects: [{ path: project.path, name: project.name }],
      level: effectiveLevel,
      promotedProject: true,
    }
  }

  /**
   * Reconciles all Bots' local `folder` grants against registered sidebar projects: any exact
   * path (or realpath) match upgrades cleanly to a `project` grant at the same level, or drops
   * the redundant `folder` grant when an equal-or-higher local `computer` grant already covers
   * the project. Parent-directory folder grants are never altered, and removing a project never
   * downgrades an existing `project` grant back to `folder`.
   */
  async reconcileRegisteredProjects(
    projects: readonly Project[] = this.host.deps.projects(),
    options?: { excludeBotId?: string; silent?: boolean },
  ): Promise<void> {
    if (!this.host.loaded() || this.host.disposed() || projects.length === 0) return
    const excludeBotId = options?.excludeBotId
    const candidateBotIds: string[] = []
    for (const bot of this.host.bots.values()) {
      if (bot.id === excludeBotId) continue
      if (bot.grants.some((g) => g.kind === 'folder' && g.hostId === null)) {
        candidateBotIds.push(bot.id)
      }
    }
    if (candidateBotIds.length === 0) return

    const platform = this.host.deps.platform
    type ProjectEntry = { id: string; project: Project }
    const projectByKey = new Map<string, ProjectEntry>()
    for (const project of projects) {
      if (project.missing) continue
      const candidates = await this.targetPaths(null, project.path)
      const keys = candidates
        .map((p) => normalizeBotProjectPath(p, platform))
        .filter((k) => k.length > 0)
      if (keys.length === 0) continue
      const entry: ProjectEntry = { id: keys[0]!, project }
      for (const key of keys) {
        if (!projectByKey.has(key)) projectByKey.set(key, entry)
      }
    }
    if (projectByKey.size === 0 || this.host.disposed()) return

    const fallbackHostName = this.host.deps.hostName().trim() || os.hostname()
    const pathKeysCache = new Map<string, string[]>()
    const keysFor = async (p: string): Promise<string[]> => {
      const cached = pathKeysCache.get(p)
      if (cached) return cached
      const keys = (await this.targetPaths(null, p))
        .map((c) => normalizeBotProjectPath(c, platform))
        .filter((k) => k.length > 0)
      pathKeysCache.set(p, keys)
      return keys
    }

    for (const botId of candidateBotIds) {
      if (this.host.disposed()) return
      let updatedBot: Bot | null = null
      await this.host.writeBot(botId, async () => {
        if (this.host.disposed()) return
        const current = this.host.bots.get(botId)
        if (!current) return

        const matchedByProject = new Map<
          string,
          {
            project: Project
            folders: Extract<BotGrant, { kind: 'project' | 'folder' }>[]
            existingProjects: Extract<BotGrant, { kind: 'project' | 'folder' }>[]
          }
        >()
        for (const grant of current.grants) {
          if (grant.kind !== 'folder' || grant.hostId !== null) continue
          let matched: ProjectEntry | undefined
          for (const key of await keysFor(grant.path)) {
            matched = projectByKey.get(key)
            if (matched) break
          }
          if (!matched) continue
          let bucket = matchedByProject.get(matched.id)
          if (!bucket) {
            bucket = { project: matched.project, folders: [], existingProjects: [] }
            matchedByProject.set(matched.id, bucket)
          }
          bucket.folders.push(grant)
        }
        if (matchedByProject.size === 0) return

        for (const grant of current.grants) {
          if (grant.kind !== 'project' || grant.hostId !== null) continue
          for (const key of await keysFor(grant.path)) {
            const matched = projectByKey.get(key)
            if (!matched) continue
            const bucket = matchedByProject.get(matched.id)
            if (bucket) {
              bucket.existingProjects.push(grant)
              break
            }
          }
        }

        const computerGrant = current.grants.find(
          (g): g is Extract<BotGrant, { kind: 'computer' }> =>
            g.kind === 'computer' && g.hostId === null,
        )
        const removed = new Set<BotGrant>()
        const added: BotGrant[] = []
        for (const { project, folders, existingProjects } of matchedByProject.values()) {
          let highestLevel: BotGrantLevel = folders[0]!.level
          for (const old of [...folders, ...existingProjects]) {
            if (grantLevelRank(old.level) > grantLevelRank(highestLevel)) {
              highestLevel = old.level
            }
          }
          if (
            computerGrant !== undefined &&
            grantLevelRank(computerGrant.level) >= grantLevelRank(highestLevel)
          ) {
            for (const folder of folders) removed.add(folder)
            continue
          }
          for (const old of [...folders, ...existingProjects]) removed.add(old)
          const hostName =
            existingProjects.find((g) => g.hostName?.trim())?.hostName?.trim() ??
            folders.find((g) => g.hostName?.trim())?.hostName?.trim() ??
            fallbackHostName
          added.push({
            kind: 'project',
            hostId: null,
            ...(hostName ? { hostName } : {}),
            path: project.path,
            name: project.name,
            level: highestLevel,
          })
        }

        const nextGrants = normalizeBotGrants([
          ...current.grants.filter((g) => !removed.has(g)),
          ...added,
        ])
        const nextBot: Bot = { ...current, grants: nextGrants, updatedAt: this.host.now() }
        await this.host.storage.saveBotConfig(nextBot)
        this.host.bots.set(botId, nextBot)
        updatedBot = nextBot
      })
      if (updatedBot !== null && !this.host.disposed() && !options?.silent) {
        const changed: Bot = updatedBot
        for (const sessionId of this.host.openChatSessions(changed)) {
          this.host.deps.sessions.markBotContextDirty?.(sessionId)
        }
        await this.host.emitBotChanged(changed)
      }
    }
  }

  /** Adds a plain folder to the grants, or allows it for the session, never lowering a grant. */
  private async applyFolderGrant(
    bot: Bot,
    host: BotHostTarget,
    folder: { path: string; name: string },
    level: BotGrantLevel,
    params: {
      sessionId: string
      decision: 'allow_once' | 'allow_permanent'
      oneDispatch?: boolean
    },
  ): Promise<void> {
    if (params.decision === 'allow_permanent') {
      const folderPaths = await this.targetPaths(host.hostId, folder.path)
      const folderKeys = new Set(
        folderPaths
          .map((p) => normalizeBotProjectPath(p, host.platform))
          .filter((k) => k.length > 0),
      )
      let savedBot: Bot | null = null
      await this.host.writeBot(bot.id, async () => {
        const current = this.host.bots.get(bot.id) ?? bot
        let had: BotGrant | undefined
        for (const g of current.grants) {
          if (g.kind !== 'folder' || g.hostId !== host.hostId) continue
          const candidates = await this.targetPaths(host.hostId, g.path)
          if (candidates.some((c) => folderKeys.has(normalizeBotProjectPath(c, host.platform)))) {
            had = g
            break
          }
        }
        const grant: BotGrant = {
          kind: 'folder',
          hostId: host.hostId,
          hostName: host.name,
          path: folder.path,
          name: folder.name,
          level:
            had && isBotPlaceGrant(had) && grantLevelRank(had.level) > grantLevelRank(level)
              ? had.level
              : level,
        }
        const grants = normalizeBotGrants([...current.grants.filter((g) => g !== had), grant])
        this.assertSafeAuthorizedHostFolders(authorizedHostsFromGrants(grants))
        const next: Bot = { ...current, grants, updatedAt: this.host.now() }
        await this.host.storage.saveBotConfig(next)
        this.host.bots.set(current.id, next)
        savedBot = next
      })
      if (savedBot) {
        const changed: Bot = savedBot
        for (const sessionId of this.host.openChatSessions(changed)) {
          this.host.deps.sessions.markBotContextDirty?.(sessionId)
        }
        await this.host.emitBotChanged(this.host.bots.get(bot.id) ?? changed)
      }
      return
    }
    if (params.oneDispatch) return
    const key = this.host.temporaryGrantKey(bot.id, params.sessionId)
    this.host.temporaryGrants.set(key, [
      ...(this.host.temporaryGrants.get(key) ?? []),
      {
        hostId: host.hostId,
        projectMode: 'selected_projects',
        projectPaths: [],
        folderPaths: [folder.path],
        level,
      },
    ])
  }

  private homeDir(): string {
    return this.host.deps.homeDir ?? os.homedir()
  }

  /** Rejects any high-risk system, root, home, secret, or Kettu data folder before persisting Bot config. */
  assertSafeAuthorizedHostFolders(hosts: readonly BotAuthorizedHost[]): void {
    const cachedById = new Map(this.remoteTargetsCache.map((t) => [t.hostId, t]))
    for (const host of hosts) {
      if (!host.extraFolders || host.extraFolders.length === 0) continue
      const isLocal = host.hostId === null
      const hostPlatform = isLocal ? this.host.deps.platform : cachedById.get(host.hostId)?.platform
      for (const folder of host.extraFolders) {
        const platform = hostPlatform ?? inferBotFolderPlatform(folder.path, 'linux')
        const safety = checkBotExtraFolderSafety(
          folder.path,
          platform,
          isLocal
            ? { homeDir: this.homeDir(), userDataPath: this.host.deps.userDataPath }
            : undefined,
        )
        if (!safety.ok) {
          throw botChangeError('unsafe_folder', invalidParams(safety.reason))
        }
      }
    }
  }

  /**
   * Validates that a local or remote extra folder exists, is a directory, and passes all
   * high-risk system/secret/root safety rules without adding it to the sidebar project list.
   */
  async checkFolder(params: {
    hostId: string | null
    path: string
  }): Promise<BotCheckFolderResult> {
    await this.host.load()
    const trimmed = params.path.trim()
    if (!trimmed) {
      return { ok: false, code: 'invalid_path', reason: 'Folder path is required.' }
    }

    if (params.hostId === null) {
      const platform = this.host.deps.platform
      const homeDir = this.homeDir()
      let candidate = trimmed
      if (isHomeRelativeBotFolderPath(trimmed, platform)) {
        const homeCheck = checkBotExtraFolderSafety(trimmed, platform, { allowHomePrefix: true })
        if (!homeCheck.ok) {
          return { ok: false, code: homeCheck.code, reason: homeCheck.reason }
        }
        candidate = `${homeDir}${trimmed.slice(1)}`
      }
      const lexicalSafety = checkBotExtraFolderSafety(candidate, platform, {
        homeDir,
        userDataPath: this.host.deps.userDataPath,
      })
      if (!lexicalSafety.ok) {
        return { ok: false, code: lexicalSafety.code, reason: lexicalSafety.reason }
      }

      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await stat(candidate)
      } catch (error) {
        const errCode = (error as NodeJS.ErrnoException).code
        if (errCode === 'ENOENT' || errCode === 'ENOTDIR') {
          return {
            ok: false,
            code: 'not_found',
            reason: `Folder "${candidate}" does not exist.`,
          }
        }
        return {
          ok: false,
          code: 'check_failed',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
      if (!info.isDirectory()) {
        return {
          ok: false,
          code: 'not_directory',
          reason: `Path "${candidate}" is not a folder.`,
        }
      }

      let canonical: string
      try {
        canonical = await realpath(candidate)
      } catch (error) {
        const errCode = (error as NodeJS.ErrnoException).code
        if (errCode === 'ENOENT' || errCode === 'ENOTDIR') {
          return {
            ok: false,
            code: 'not_found',
            reason: `Folder "${candidate}" does not exist.`,
          }
        }
        return {
          ok: false,
          code: 'check_failed',
          reason: error instanceof Error ? error.message : String(error),
        }
      }

      const realSafety = checkBotExtraFolderSafety(canonical, platform, {
        homeDir,
        userDataPath: this.host.deps.userDataPath,
      })
      if (!realSafety.ok) {
        return { ok: false, code: realSafety.code, reason: realSafety.reason }
      }
      return {
        ok: true,
        path: canonical,
        name: botProjectBasename(canonical, platform),
      }
    }

    const allTargets = await this.discoverAllTargets()
    const remoteHost = allTargets.find((item) => item.hostId === params.hostId)
    if (!remoteHost) {
      return {
        ok: false,
        code: 'host_not_found',
        reason: this.missingReason(params.hostId),
      }
    }
    if (!hostReachable(remoteHost)) {
      const offline = `Remote computer "${remoteHost.name}" is offline. Wait until it comes back online to verify the folder.`
      return {
        ok: false,
        code: remoteHost.stale ? 'check_failed' : 'host_offline',
        reason: unreachableText(remoteHost, offline),
      }
    }

    const preCheck = checkBotExtraFolderSafety(trimmed, remoteHost.platform, {
      allowHomePrefix: true,
    })
    if (!preCheck.ok) {
      return { ok: false, code: preCheck.code, reason: preCheck.reason }
    }

    const remoteRes = await this.host.callRemote({
      kind: 'check_folder',
      hostId: params.hostId,
      path: trimmed,
    })
    if (!remoteRes.ok) {
      return {
        ok: false,
        code: remoteRes.code === 'offline' ? 'host_offline' : 'check_failed',
        reason: remoteRes.message,
      }
    }
    const payload = remoteRes.data as BotCheckFolderResult | null | undefined
    if (!payload || typeof payload !== 'object' || typeof payload.ok !== 'boolean') {
      return {
        ok: false,
        code: 'check_failed',
        reason: `Remote computer "${remoteHost.name}" returned an invalid folder check response.`,
      }
    }
    if (!payload.ok) return payload

    const finalSafety = checkBotExtraFolderSafety(payload.path, remoteHost.platform)
    if (!finalSafety.ok) {
      return { ok: false, code: finalSafety.code, reason: finalSafety.reason }
    }
    return {
      ok: true,
      path: payload.path,
      name: payload.name || botProjectBasename(payload.path, remoteHost.platform),
    }
  }

  private hasReconcilableWaitingForHost(hostId: string): boolean {
    for (const req of this.host.requests.values()) {
      if (
        req.targetHostId !== hostId ||
        req.status !== 'waiting_host' ||
        req.archivedAt !== null ||
        req.supersededBy ||
        this.host.activeRequestStarts.has(req.id)
      ) {
        continue
      }
      const bot = this.host.bots.get(req.botId)
      if (bot && !bot.paused) return true
    }
    return false
  }
}
