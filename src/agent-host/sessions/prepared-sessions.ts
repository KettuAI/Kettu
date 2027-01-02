// Sessions opened ahead of their first message.

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { SessionSummary } from '@shared/agent-host'
import { isFullAccessMode } from '@shared/agents'
import { isBotPathEqualOrInside, checkBotExtraFolderSafety, type BotSessionRef } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import {
  type SessionStatus,
  type ConfigOption,
  type AgentId,
  type SessionView,
  harnessOf,
  type SessionProviderView,
  type FromSession,
} from '@shared/thread'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { mergeStartValues, isValueOf } from '../agent-options'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import { agyModelOptionOf, isAgyModelOptionId } from '../acp/agy-model'
import type { SessionOptions, AgentConnection } from '../connection'
import { invalidParams, HostError } from '../errors'
import { t } from '../i18n'
import { samePath, pathKey } from '../paths'
import { watchSettings } from '../prepared'
import type { SessionRecord, WorktreeRecord } from '../storage'
import {
  type Live,
  type BotPreparedSlot,
  type PreparedSlot,
  type PrepareParams,
  type Prepared,
  preparedKey,
} from './live'
import type { SessionManagerDeps, SessionTimings } from './deps'
import { cloneWorktreeRecord, sessionDrive, workDir } from './worktree-records'
import { normalizeTransientAuthError, isCredentialExpiredError } from './notices'
import { replacedNotice, unmetValues } from './config-values'
import { removedWhileStarting } from './start-cancelled'
import type { ProviderPins } from './provider-pins'
import type { StartOptions } from './start-options'
import type { FrozenPrefixes } from './frozen-prefixes'
import type { SessionRenewal } from './session-renewal'

/** What it needs of the session manager. */
export interface PreparedSessionsHost {
  readonly deps: SessionManagerDeps
  readonly now: () => number
  readonly providerPins: ProviderPins
  readonly live: Map<string, Live>
  readonly startOptions: StartOptions
  readonly frozenPrefixes: FrozenPrefixes
  readonly renewal: SessionRenewal
  readonly botPreparedSlots: Map<string, BotPreparedSlot>
  readonly preparedSlots: Map<string, PreparedSlot>
  readonly timings: SessionTimings
  readonly droppedPrepared: WeakSet<Live>
  assertValidParentForChild(
    parentId: string,
    options: { allowNonUserOrigin: boolean },
  ): SessionRecord
  isScratchRecord(
    record: Pick<SessionRecord, 'projectPath' | 'scratch'> &
      Partial<Pick<SessionRecord, 'origin' | 'parentId' | 'projectOwner'>>,
  ): boolean
  recordOf(sessionId: string): SessionRecord
  projectOwnerOf(projectPath: string, asked?: string): string | undefined
  sessionFoldersOf(projectPath: string, projectOwner?: string): Promise<string[] | undefined>
  makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live
  cwdOf(live: Live, options?: { recoverGone?: boolean; hintText?: string }): Promise<string>
  attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions>
  effectivePrepareOptions(
    live: Live,
    picks: Readonly<Record<string, string | boolean>>,
    targetConfig?: readonly ConfigOption[],
    options?: { ignoreRememberedMode?: boolean },
  ): Promise<Record<string, string | boolean>>
  startsInFullAccess(
    live: Pick<Live, 'record' | 'routineScope' | 'routineMode' | 'startedMode' | 'createMaxRank'>,
    values: Record<string, string | boolean>,
  ): boolean
  explicitInitialMode(
    live: Live,
    values: Readonly<Record<string, string | boolean>>,
    cwd: string,
    options?: { ignoreRememberedMode?: boolean },
  ): Promise<string | undefined>
  removeUnlisted(sessionId: string, runtime: AgentRuntime, acpSessionId: string): Promise<void>
  stopped(): boolean
  adoptBridgeLease(live: Live, launch?: SessionProviderLaunchSpec): void
  attach(live: Live, connection: AgentConnection): void
  attachedOn(live: Live, version: string | undefined, resumed: boolean): void
  defaultConfigForCache(
    agentId: AgentId,
    own: readonly ConfigOption[],
    cached: readonly ConfigOption[],
    options?: { explicitMode?: boolean; explicitModel?: boolean },
  ): ConfigOption[]
  update(live: Live, changes: Partial<SessionView>): void
  startModeOf(agentId: AgentId): Record<string, string>
  inheritedParentModeOf(
    parentId: string,
    targetAgentId: AgentId,
    targetConfig?: readonly ConfigOption[],
  ): Promise<Record<string, string>>
  modeOptionIdsOf(agentId: AgentId, config?: readonly ConfigOption[]): Set<string>
  prepare(
    params: PrepareParams & { options?: Record<string, string | boolean>; replace?: boolean },
    portId: string,
  ): Promise<SessionSummary>
  dropLive(live: Live, options?: { unload?: boolean }): void
  forget(sessionId: string, prepared?: boolean, deferActivityRefresh?: boolean): void
}

/** Opens a session before it is needed and hands it over. */
export class PreparedSessions {
  constructor(private readonly host: PreparedSessionsHost) {}

  async openPrepared(
    params: PrepareParams & { options?: Record<string, string | boolean> },
    portId: string,
    key: string,
    externalConfigChanged = false,
  ): Promise<Live> {
    const { projects, scratch } = this.host.deps
    let projectPath: string
    let worktree: WorktreeRecord | undefined
    if (params.parentId !== undefined) {
      const parent = this.host.assertValidParentForChild(params.parentId, {
        allowNonUserOrigin: false,
      })
      projectPath = parent.projectPath
      if (
        params.projectPath !== null &&
        !samePath(params.projectPath, projectPath, this.host.deps.platform)
      ) {
        throw invalidParams(t('session.subSessionProject'))
      }
      if (parent.worktree) worktree = cloneWorktreeRecord(parent.worktree)
    } else {
      projectPath =
        params.projectPath === null
          ? await scratch.create()
          : await projects.resolveDirectory(params.projectPath)
    }
    const isScratch =
      params.projectPath === null ||
      (params.parentId !== undefined &&
        this.host.isScratchRecord(this.host.recordOf(params.parentId))) ||
      scratch.contains(projectPath)
    const now = this.host.now()
    const projectOwner =
      params.parentId !== undefined
        ? (this.host.recordOf(params.parentId).projectOwner ??
          this.host.projectOwnerOf(projectPath))
        : this.host.projectOwnerOf(projectPath, params.projectOwner)
    const parentRecord =
      params.parentId !== undefined ? this.host.recordOf(params.parentId) : undefined
    const folders = worktree
      ? undefined
      : (parentRecord?.folders ?? (await this.host.sessionFoldersOf(projectPath, projectOwner)))
    const resolvedProvider = this.host.providerPins.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(worktree
        ? {}
        : sessionDrive(this.host.deps, projectPath, params.projectPath, parentRecord)),
      ...(isScratch ? { scratch: true as const } : {}),
      ...(projectOwner ? { projectOwner } : {}),
      ...(folders && folders.length > 1 ? { folders: [...folders] } : {}),
      ...(worktree ? { worktree } : {}),
      title: null,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: params.parentId ?? null,
      origin: 'user',
      description: null,
      branch: null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const options = resolvedProvider.options
    const live = this.host.makeLive(record, false, 'starting')
    live.unread = false
    const prepared: Prepared = {
      portId,
      key,
      params: {
        agentId: params.agentId,
        projectPath: params.projectPath,
        ...(params.projectOwner !== undefined ? { projectOwner: params.projectOwner } : {}),
        ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
        ...(params.provider !== undefined ? { provider: params.provider } : {}),
        explicitOfficial: resolvedProvider.explicitOfficial,
      },
      openedAt: now,
      notices: [],
      opening: Promise.resolve(),
      scratch: params.projectPath === null && params.parentId === undefined,
      fullAccess: false,
      ...(externalConfigChanged ? { externalConfigChanged: true } : {}),
      adopting: null,
      unwatch: null,
    }
    live.prepared = prepared
    prepared.opening = this.host.deps.agents
      .whileOpening(record.agentId, this.runPrepare(live, options))
      .catch(async (error: unknown) => {
        if (live.prepared === prepared) await this.dropPrepared(live)
        throw error
      })
    // A failure reaches the caller that waits; a replacement nobody waits for only logs it.
    prepared.opening.catch((error: unknown) => {
      if (error instanceof HostError && error.code === 'not_found') return
      this.host.deps.diagnostics.log(
        'warn',
        `Could not prepare a ${record.agentId} session: ${agentError(error).message}`,
      )
    })
    return live
  }

  /** `session/new` in the session's folder, then the remembered values and the window's picks. */
  private async runPrepare(live: Live, picks: Record<string, string | boolean>): Promise<void> {
    const { agentId } = live.record
    const gone = (): boolean => live.closing || this.host.live.get(live.id) !== live
    await this.host.deps.agentProviders?.ensureAddedAgentConfig?.(agentId)
    await this.host.deps.agentProviders?.ensureOpenCodeProviderCached?.(
      agentId,
      live.record.provider,
    )
    if (gone()) throw removedWhileStarting()
    let runtime = await this.host.deps.agents.ensureReady(agentId)
    void this.removeLeftovers(runtime)
    if (gone()) throw removedWhileStarting()
    const mapPrepareError = (error: unknown): HostError => {
      if (gone()) return removedWhileStarting()
      this.host.deps.agents.noteNetworkError?.(agentId, error)
      const mapped = normalizeTransientAuthError(
        agentId,
        error,
        agentError(error),
        this.host.deps.agents.isProxyUnreachable?.(agentId) === true,
      )
      // Third-party model provider auth failures are session-scoped and never lock official sign-in.
      if (mapped.code === 'auth_required' && !live.record.provider) {
        this.host.deps.agents.authRequired(
          agentId,
          isCredentialExpiredError(error, mapped) ? { credentialExpired: true } : undefined,
        )
      }
      return mapped
    }
    let cwd: string
    try {
      cwd = await this.host.cwdOf(live)
    } catch (error) {
      throw mapPrepareError(error)
    }
    if (gone()) throw removedWhileStarting()
    const openPrepareOnce = async (currentRuntime: AgentRuntime) => {
      let nextAttach = await this.host.attachOptions(live.id, live.record, currentRuntime)
      const ignoreRememberedMode = live.prepared?.externalConfigChanged === true
      const initialWanted = await this.host.effectivePrepareOptions(live, picks, undefined, {
        ignoreRememberedMode,
      })
      const startsFullAccess = this.host.startsInFullAccess(live, initialWanted)
      const explicitMode = await this.host.explicitInitialMode(live, initialWanted, cwd, {
        ignoreRememberedMode,
      })
      if (live.prepared) {
        live.prepared.fullAccess = startsFullAccess
        live.prepared.followNativeMode =
          harnessOf(agentId) === 'codex' && explicitMode === undefined && !startsFullAccess
      }
      if (startsFullAccess) {
        nextAttach = { ...nextAttach, fullAccess: true }
      }
      if (explicitMode !== undefined) {
        nextAttach = { ...nextAttach, initialMode: explicitMode }
      }
      try {
        if (gone()) throw removedWhileStarting()
        const nextSetup = await currentRuntime.connection.newSession(cwd, nextAttach)
        return { setup: nextSetup, attach: nextAttach }
      } catch (error) {
        nextAttach.providerLaunch?.bridgeLease?.release()
        throw error
      }
    }
    let setup
    let attach: SessionOptions
    try {
      const opened = await openPrepareOnce(runtime)
      setup = opened.setup
      attach = opened.attach
    } catch (error) {
      throw mapPrepareError(error)
    }
    this.host.deps.prepared?.add({
      agentId,
      acpSessionId: setup.sessionId,
      cwd,
    })
    if (gone()) {
      attach.providerLaunch?.bridgeLease?.release()
      await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
      this.host.deps.prepared?.remove(agentId, setup.sessionId)
      throw removedWhileStarting()
    }
    const cachedBeforePrepare = this.host.deps.options?.get(agentId)?.config ?? []
    const rememberedBeforePrepare = this.host.deps.options?.rememberedOf(agentId) ?? {}
    const expectsAgyModel =
      !live.record.provider &&
      harnessOf(agentId) === 'antigravity' &&
      (agyModelOptionOf(cachedBeforePrepare) !== undefined ||
        Object.keys(picks).some((id) => isAgyModelOptionId(id, cachedBeforePrepare)) ||
        Object.keys(rememberedBeforePrepare).some((id) =>
          isAgyModelOptionId(id, cachedBeforePrepare),
        ))
    const isPoisonedAgySetup = (
      currentRuntime: AgentRuntime,
      currentSetup: { sessionId: string; config: ConfigOption[] },
    ): boolean =>
      this.host.startOptions.isDegradedAgyConfig(agentId, currentSetup.config, {
        provider: live.record.provider,
        connection: currentRuntime.connection,
        acpSessionId: currentSetup.sessionId,
        requireModelOption: expectsAgyModel,
      })
    if (expectsAgyModel && isPoisonedAgySetup(runtime, setup) && !this.host.stopped()) {
      this.host.deps.diagnostics.log(
        'warn',
        `Prepared session ${live.id} (${agentId}): session/new returned an empty or missing model table; retrying once with a fresh connection`,
      )
      this.host.deps.diagnostics.event(
        agentId,
        'agy poisoned process evicted',
        `${live.id}: empty model table on prepare session/new`,
      )
      attach.providerLaunch?.bridgeLease?.release()
      await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
      this.host.deps.prepared?.remove(agentId, setup.sessionId)
      if (!runtime.init.capabilities.closeSession) {
        await this.host.deps.agents
          .recycleUnhealthy?.(agentId, 'empty model table on session/new')
          .catch(() => {})
      }
      if (gone()) throw removedWhileStarting()
      try {
        runtime = await this.host.deps.agents.ensureReady(agentId)
        if (gone()) throw removedWhileStarting()
        const retried = await openPrepareOnce(runtime)
        setup = retried.setup
        attach = retried.attach
      } catch (error) {
        throw mapPrepareError(error)
      }
      this.host.deps.prepared?.add({
        agentId,
        acpSessionId: setup.sessionId,
        cwd,
      })
      if (gone()) {
        attach.providerLaunch?.bridgeLease?.release()
        await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
        this.host.deps.prepared?.remove(agentId, setup.sessionId)
        throw removedWhileStarting()
      }
    }
    if (expectsAgyModel && isPoisonedAgySetup(runtime, setup)) {
      this.host.deps.diagnostics.log(
        'warn',
        `Prepared session ${live.id} (${agentId}): session/new still missing model table after retry; aborting prepare to preserve cached models`,
      )
      attach.providerLaunch?.bridgeLease?.release()
      await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
      this.host.deps.prepared?.remove(agentId, setup.sessionId)
      if (!runtime.init.capabilities.closeSession) {
        await this.host.deps.agents
          .recycleUnhealthy?.(agentId, 'empty model table on session/new')
          .catch(() => {})
      }
      throw new HostError(
        'agent_error',
        t('antigravity.model.notSpecified', { agent: this.host.deps.agents.name(agentId) }),
      )
    }
    this.host.adoptBridgeLease(live, attach.providerLaunch)
    if (
      live.prepared &&
      harnessOf(agentId) === 'antigravity' &&
      runtime.connection.offersFullAccess?.() === true
    ) {
      const openedMode = setup.config.find(
        (item) => item.category === 'mode' && item.type === 'select',
      )?.value
      live.prepared.fullAccess =
        typeof openedMode === 'string' && isFullAccessMode(openedMode, live.record.agentId)
    }
    live.record.acpSessionId = setup.sessionId
    this.host.frozenPrefixes.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
    this.host.renewal.stampConfig(live.record)
    this.host.attach(live, runtime.connection)
    this.host.attachedOn(live, setup.harnessVersion, false)
    await this.host.providerPins.pinCodexProviderFromSetup(live, setup)
    if (gone()) throw removedWhileStarting()
    // The cache names values the session no longer lists, so it is read before it takes them.
    const cached = this.host.deps.options?.get(agentId)?.config ?? []
    const own = setup.config
    const cacheConfig =
      attach.fullAccess || attach.initialMode !== undefined
        ? this.host.defaultConfigForCache(agentId, own, cached, {
            explicitMode: attach.initialMode !== undefined,
          })
        : own
    const poisonedAgyNew = isPoisonedAgySetup(runtime, setup)
    const replaced = poisonedAgyNew
      ? []
      : (this.host.deps.options?.started(
          agentId,
          cacheConfig,
          pathKey(live.record.projectPath, this.host.deps.platform),
          setup.modelLevels,
          setup.modelSpeeds,
          {
            externalConfigChanged: live.prepared?.externalConfigChanged === true,
            onProvider: live.record.provider !== undefined,
          },
        ) ?? [])
    if (own.length > 0 && !poisonedAgyNew && live.record.provider === undefined)
      this.host.startOptions.noteSessionOptionsObserved(
        agentId,
        live.record.projectPath,
        cached,
        own,
      )
    this.host.update(live, {
      acpSessionId: setup.sessionId,
      config: setup.config,
      provider: live.record.provider ? { ...live.record.provider } : null,
      error: null,
    })
    const rawRemembered = this.host.deps.options?.rememberedForStart(agentId) ?? {}
    const remembered = live.record.provider
      ? this.host.providerPins.withoutRememberedModels(agentId, rawRemembered, own)
      : rawRemembered
    const startMode = this.host.startModeOf(agentId)
    const inherited =
      live.record.parentId !== null
        ? await this.host.inheritedParentModeOf(live.record.parentId, agentId, own)
        : {}
    const wanted: Record<string, string | boolean> = mergeStartValues(
      own,
      remembered,
      startMode,
      inherited,
      picks,
    )
    const modeIds = this.host.modeOptionIdsOf(agentId, own)
    const skipRemember = new Set<string>()
    if (live.record.provider) {
      for (const modelId of this.host.providerPins.modelOptionIdsOf(agentId, own)) {
        skipRemember.add(modelId)
      }
    }
    for (const id of Object.keys(remembered)) {
      if (!(id in picks)) skipRemember.add(id)
      if (modeIds.has(id) && !(id in startMode) && !(id in inherited) && !(id in picks)) {
        if (wanted[id] === undefined) continue
        const opt = own.find((o) => o.id === id)
        if (!opt || !isValueOf(opt, wanted[id]!)) {
          delete wanted[id]
        } else {
          skipRemember.add(id)
        }
      }
    }
    for (const id of Object.keys(startMode)) {
      if (!(id in picks)) skipRemember.add(id)
    }
    for (const id of Object.keys(inherited)) {
      if (!(id in picks)) skipRemember.add(id)
    }
    const config = await this.host.startOptions.applyStartOptions(
      live,
      runtime.connection,
      wanted,
      {
        skipRemember,
        applyRememberedEffort: true,
        stop: () => gone() || runtime.connection.isClosed,
      },
    )
    if (gone()) throw removedWhileStarting()
    if (live.prepared) {
      live.prepared.notices = [
        ...replaced.map((r) => replacedNotice(r, config, cached)),
        ...unmetValues(wanted, own, config, cached),
      ]
      this.watchPrepared(live)
    }
    this.host.update(live, { status: 'ready' })
    if (!live.record.provider) this.host.deps.agents.signedIn(agentId)
  }

  /** Replaces the prepared session once the agent's settings change on disk. */
  watchPrepared(live: Live): void {
    if (this.host.stopped()) return
    const prepared = live.prepared
    const targets =
      prepared && this.host.deps.settingsTargets?.(live.record.agentId, workDir(live.record))
    if (!prepared || !targets?.length) return
    prepared.unwatch = watchSettings(
      targets,
      () => {
        if (this.host.stopped()) return
        if (prepared.bot) {
          const botSlot = this.host.botPreparedSlots.get(prepared.portId)
          if (!botSlot || live.prepared !== prepared || botSlot.current !== live) return
          botSlot.stale = true
          if (!prepared.adopting) void this.dropPrepared(live).catch(() => {})
          return
        }
        const slot = this.host.preparedSlots.get(prepared.portId)
        if (!slot || live.prepared !== prepared || slot.current !== live) return
        slot.stale = true
        this.host.prepare({ ...prepared.params, replace: true }, prepared.portId).catch(() => {})
      },
      this.host.timings.settingsDelayMs,
      (message) => this.host.deps.diagnostics.log('warn', message),
    )
  }

  /** 自定义无项目根目录变更后，丢弃尚未采纳的无项目预热草稿会话并清理空目录。 */
  async dropPreparedScratch(): Promise<void> {
    const waits: Promise<void>[] = []
    for (const live of [...this.host.live.values()]) {
      if (live.prepared?.scratch && !live.prepared.adopting) {
        waits.push(this.dropPrepared(live).catch(() => {}))
      }
    }
    if (waits.length > 0) await Promise.all(waits)
  }

  /** Drops un-adopted prepared draft sessions for `agentId` matching an optional predicate. */
  async dropPreparedFor(agentId: AgentId, predicate?: (live: Live) => boolean): Promise<void> {
    const waits: Promise<void>[] = []
    for (const live of [...this.host.live.values()]) {
      if (
        live.record.agentId === agentId &&
        live.prepared &&
        !live.prepared.adopting &&
        (!predicate || predicate(live))
      ) {
        waits.push(this.dropPrepared(live).catch(() => {}))
      }
    }
    if (waits.length > 0) await Promise.all(waits)
  }

  /** Takes the prepared session off its window and removes it from its agent, leaving no trace. */
  async dropPrepared(live: Live, { agentGone = false } = {}): Promise<void> {
    const prepared = live.prepared
    if (!prepared) return
    // Before it stops counting as prepared: what its end settles would list it for every client.
    this.host.droppedPrepared.add(live)
    live.prepared = null
    if (prepared.idleTimer) {
      clearTimeout(prepared.idleTimer)
      prepared.idleTimer = null
    }
    prepared.unwatch?.()
    if (prepared.bot) {
      const slot = this.host.botPreparedSlots.get(prepared.portId)
      if (slot?.current === live) slot.current = null
      if (slot?.next === live) slot.next = null
      if (slot && !slot.current && !slot.next) this.host.botPreparedSlots.delete(prepared.portId)
    } else {
      const slot = this.host.preparedSlots.get(prepared.portId)
      if (slot?.current === live) slot.current = null
      if (slot?.next === live) slot.next = null
      if (slot && !slot.current && !slot.next) this.host.preparedSlots.delete(prepared.portId)
    }
    live.closing = true
    const { agentId, acpSessionId, projectPath } = live.record
    const connected = live.connection !== null && !!acpSessionId
    this.host.frozenPrefixes.clearPromptPrefix(live.record)
    if (this.host.live.get(live.id) === live) this.host.dropLive(live)
    this.host.forget(live.id, true)
    const runtime = this.host.deps.agents.runtime(agentId)
    // An agent that exited took the session with it, but for one that stores it the record stays
    // for the next start to remove.
    if (connected && runtime && !agentGone) {
      await this.host.removeUnlisted(live.id, runtime, acpSessionId)
      this.host.deps.prepared?.remove(agentId, acpSessionId)
    }
    if (prepared.scratch) await this.host.deps.scratch.removeIfEmpty(projectPath)
  }

  /** The prepared sessions a host that stopped without removing them left in the agent. */
  async removeLeftovers(runtime: AgentRuntime): Promise<void> {
    for (const left of this.host.deps.prepared?.takeLeftovers(runtime.agentId) ?? []) {
      await this.host.removeUnlisted(
        `left by an earlier run in ${left.cwd}`,
        runtime,
        left.acpSessionId,
      )
      this.host.deps.prepared?.remove(left.agentId, left.acpSessionId)
    }
  }

  private matchingReadyPrepared(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      preparedId?: string
    },
    projectPath: string,
    portId?: string,
  ): Live | null {
    if (params.preparedId === undefined) return null
    const asked = this.host.live.get(params.preparedId)
    if (!asked?.prepared || asked.prepared.bot || asked.record.agentId !== params.agentId) {
      return null
    }
    if (portId !== undefined && asked.prepared.portId !== portId) return null
    if (asked.record.parentId !== (params.parentId ?? null)) return null
    if (asked.thread.session.status !== 'ready') return null
    if (this.host.preparedSlots.get(asked.prepared.portId)?.stale) return null
    if (
      params.projectPath === null
        ? !asked.prepared.scratch
        : !samePath(asked.record.projectPath, projectPath, this.host.deps.platform)
    ) {
      return null
    }
    return asked
  }

  /**
   * Drops untouched permission mode values echoed from a prepared session that is still following
   * the agent's native config (`followNativeMode`), so non-adopted starts (such as a new worktree)
   * keep following local config without turning it into an explicit override or remembered mode.
   */
  withoutUntouchedFollowPreparedMode(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      preparedId?: string
    },
    projectPath: string,
    options: Record<string, string | boolean>,
    portId?: string,
  ): { options: Record<string, string | boolean>; stripped: string[] } {
    const asked = this.matchingReadyPrepared(params, projectPath, portId)
    if (!asked?.prepared?.followNativeMode) return { options, stripped: [] }
    const stripped: string[] = []
    let next: Record<string, string | boolean> | null = null
    for (const option of asked.thread.session.config) {
      if (option.category !== 'mode') continue
      if (options[option.id] === option.value) {
        if (next === null) next = { ...options }
        delete next[option.id]
        stripped.push(option.id)
      }
    }
    return { options: next ?? options, stripped }
  }

  /**
   * Effective config values from a referenced prepared session that could not be adopted (for
   * example because the new session runs in a new worktree or as a role), so one-off choices
   * such as permission mode still carry into the created session.
   */
  preparedOptionsOf(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      preparedId?: string
    },
    projectPath: string,
    options: Record<string, string | boolean>,
    portId?: string,
  ): Record<string, string | boolean> {
    const asked = this.matchingReadyPrepared(params, projectPath, portId)
    if (!asked?.prepared) return {}
    const config = asked.thread.session.config
    const model = config.find((o) => o.category === 'model' && o.type === 'select')
    const switchedModel =
      model !== undefined && model.id in options && options[model.id] !== model.value
    const values: Record<string, string | boolean> = {}
    for (const option of config) {
      if (switchedModel && option.category === 'thought_level') continue
      if (option.category === 'mode' && asked.prepared.followNativeMode) continue
      values[option.id] = option.value
    }
    return values
  }

  /**
   * Verifies that `canonicalTarget` stays within at least one canonical authorized grant root
   * after symlink resolution and passes extra-folder safety checks. Fail-closed on traversal
   * segments, unresolvable/broken roots, secret directories, or symlink escapes.
   */
  async assertAuthorizedRootContainment(
    rawProjectPath: string,
    canonicalTarget: string,
    authorizedRoots: readonly string[],
  ): Promise<void> {
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawProjectPath)) {
      throw new HostError(
        'forbidden',
        `Path "${rawProjectPath}" must not contain ".." traversal segments inside an authorized root.`,
      )
    }
    let contained = false
    for (const rawRoot of authorizedRoots) {
      const trimmedRoot = rawRoot.trim()
      if (!trimmedRoot || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmedRoot)) continue
      let canonicalRoot: string
      try {
        canonicalRoot = await this.host.deps.projects.resolveDirectory(trimmedRoot)
      } catch {
        continue
      }
      if (isBotPathEqualOrInside(canonicalTarget, canonicalRoot, this.host.deps.platform)) {
        contained = true
        break
      }
    }
    if (!contained) {
      throw new HostError(
        'forbidden',
        `Path "${rawProjectPath}" resolves outside the authorized root.`,
      )
    }
    const safety = checkBotExtraFolderSafety(canonicalTarget, this.host.deps.platform, {
      homeDir: this.host.deps.fileAccess?.homeDir ?? homedir(),
      ...(this.host.deps.userDataPath ? { userDataPath: this.host.deps.userDataPath } : {}),
    })
    if (!safety.ok) {
      throw new HostError('forbidden', safety.reason)
    }
  }

  /**
   * Resolves the prepared session to adopt for `sessions.create`: the explicit `preparedId` when
   * supplied, or the window's matching in-flight/ready prepared session for the same agent, folder
   * and parent when the first send races ahead of `sessions.prepare`'s response.
   */
  preparedCandidateForCreate(
    params: {
      agentId: AgentId
      projectPath: string | null
      projectOwner?: string
      parentId?: string
      provider?: SessionProviderView | null
      options?: Record<string, string | boolean>
      preparedId?: string
      worktree?: { base?: string; branch?: string; repositories?: string[] } | { path: string }
      existingWorktree?: WorktreeRecord
      startedBy?: string
      from?: FromSession
      scope?: PermissionScope
      bot?: BotSessionRef
      allowedPaths?: string[]
      authorizedRoots?: string[]
    },
    portId?: string,
  ):
    | { preparedId: string; explicit: true }
    | { preparedId: string; explicit: false; options?: Record<string, string | boolean> }
    | null {
    if (
      params.worktree !== undefined ||
      params.existingWorktree !== undefined ||
      (params.allowedPaths && params.allowedPaths.length > 0) ||
      params.authorizedRoots !== undefined
    ) {
      return null
    }
    const resolved = this.host.providerPins.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    if (params.preparedId !== undefined) {
      const held = this.host.live.get(params.preparedId)
      if (held?.prepared?.bot) return null
      // Its folders are those of the project it was opened for.
      if (held?.prepared && held.prepared.params?.projectOwner !== params.projectOwner) return null
      const heldPid = held?.record.provider?.providerId ?? null
      const wantedPid = resolved.provider?.providerId ?? null
      const heldModel = held?.record.provider?.model?.trim() || null
      const wantedModel = resolved.provider?.model?.trim() || null
      const heldExplicit = held?.record.explicitOfficial === true
      if (
        held &&
        (heldPid !== wantedPid ||
          (wantedModel !== null && heldModel !== wantedModel) ||
          heldExplicit !== resolved.explicitOfficial)
      ) {
        return null
      }
      return { preparedId: params.preparedId, explicit: true }
    }
    if (
      portId === undefined ||
      params.bot !== undefined ||
      params.scope !== undefined ||
      params.startedBy !== undefined ||
      params.from !== undefined
    ) {
      return null
    }
    const slot = this.host.preparedSlots.get(portId)
    if (!slot) return null
    const key = preparedKey({
      agentId: params.agentId,
      projectPath: params.projectPath,
      ...(params.projectOwner !== undefined ? { projectOwner: params.projectOwner } : {}),
      ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
      provider: resolved.provider,
      explicitOfficial: resolved.explicitOfficial,
    })
    const candidate = slot.next ?? (slot.stale ? null : slot.current)
    if (!candidate?.prepared || candidate.prepared.adopting || candidate.prepared.key !== key) {
      return null
    }
    return {
      preparedId: candidate.id,
      explicit: false,
      ...(params.options ? { options: resolved.options } : {}),
    }
  }
}
