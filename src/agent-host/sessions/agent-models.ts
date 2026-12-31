// The models each agent offers, and refreshing them.

import { type SessionView, type ConfigOption, type AgentId, harnessOf } from '@shared/thread'
import { withFreshModels, hasModelOption } from '../agent-options'
import type { ModelCatalogScope } from '../catalog'
import type { AgentConnection } from '../connection'
import { pathKey } from '../paths'
import type { SessionRecord } from '../storage'
import type { ThreadHead, StoredSession } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { MODELS_FRESH_MS } from './constants'
import { workDir } from './worktree-records'
import type { ProviderEfforts } from './provider-efforts'

/** What it needs of the session manager. */
export interface AgentModelsHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly watchers: Map<string, Set<string>>
  readonly providerEfforts: ProviderEfforts
  readonly records: Map<string, SessionRecord>
  readonly seqs: Map<string, number>
  readonly now: () => number
  readonly releasing: Map<string, Promise<void>>
  update(live: Live, changes: Partial<SessionView>): void
  withPendingModel(
    live: Live,
    config: ConfigOption[],
    options?: { preserveBase?: boolean },
  ): ConfigOption[]
  persist(live: Live): void
  readHead(record: SessionRecord): Promise<(ThreadHead & { session: StoredSession }) | null>
  stopped(): boolean
  assertRegistered(sessionId: string): void
  recordOf(sessionId: string): SessionRecord
  revive(sessionId: string): Promise<Live>
  activeTurnCount(agentId: AgentId): number
  holdReason(
    live: Live,
    options?: { ignorePromptSubmitHold?: boolean; ignoreScheduledHold?: boolean },
  ): string | null
  release(live: Live, why: string): void
  attachClosed(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean; fallbackModel?: string },
  ): Promise<AgentConnection>
}

/** Reads the models of an agent and passes fresh ones on. */
export class AgentModels {
  /** Most recent refreshed model catalog per scope (agent-wide for Codex, per-folder otherwise). */
  private readonly modelsRefreshed = new Map<string, { readAt: number; config: ConfigOption[] }>()
  /** In-flight `readConfig` lookups by catalog scope so sibling sessions coalesce onto one RPC. */
  private readonly modelsReading = new Map<string, Promise<ConfigOption[] | null>>()

  constructor(private readonly host: AgentModelsHost) {}

  private modelCatalogScope(agentId: AgentId): ModelCatalogScope {
    return this.host.deps.agents.modelCatalogScope?.(agentId) ?? 'folder'
  }

  /** Catalog refresh scope key: agent-wide or per-(agent, folder) as declared by the agent. */
  private modelCatalogScopeKey(agentId: AgentId, folder: string): string {
    return this.modelCatalogScope(agentId) === 'agent'
      ? agentId
      : `${agentId}\0${pathKey(folder, this.host.deps.platform)}`
  }

  /** Drops cached refresh timestamps for `agentId` when its account or external config changes. */
  clearModelsRefreshed(agentId: AgentId): void {
    const prefix = `${agentId}\0`
    for (const key of [...this.modelsRefreshed.keys()]) {
      if (key === agentId || key.startsWith(prefix)) this.modelsRefreshed.delete(key)
    }
  }

  /** The agent's models were just read by hand, so the sessions a window shows list them too. */
  async refreshAgentModels(agentId: AgentId): Promise<void> {
    this.clearModelsRefreshed(agentId)
    this.host.deps.agents.refusedLightModels?.clear(agentId)
    const shown = [...this.host.live.values()].filter(
      (live) =>
        live.record.agentId === agentId && !live.prepared && this.host.watchers.get(live.id)?.size,
    )
    for (const live of shown) live.modelsReadAt = null
    await Promise.all(shown.map((live) => this.refreshModels(live.id)))
  }

  /** Agent-wide or scope-matched fresh catalog options applicable to a detached session, if any. */
  private cachedCatalogFor(record: SessionRecord): readonly ConfigOption[] | null {
    if (record.origin === 'subagent' || record.provider) return null
    const folder = workDir(record)
    const refreshed = this.modelsRefreshed.get(this.modelCatalogScopeKey(record.agentId, folder))
    if (refreshed && refreshed.config.length > 0) return refreshed.config
    const entry = this.host.deps.options?.get(record.agentId)
    if (!entry || entry.provisional || entry.config.length === 0) return null
    if (this.modelCatalogScope(record.agentId) === 'agent') return entry.config
    const folders = entry.defaults ? Object.keys(entry.defaults) : []
    if (
      folders.length === 0 ||
      folders[folders.length - 1] === pathKey(folder, this.host.deps.platform)
    ) {
      return entry.config
    }
    return null
  }

  /** Merges fresh agent-wide catalog choices into a detached session's saved config without changing its picks. */
  mergeDetachedCatalogModels(record: SessionRecord, config: ConfigOption[]): ConfigOption[] {
    if (config.length === 0) return config
    if (record.provider) return this.host.providerEfforts.kept(record, config)
    const fresh = this.cachedCatalogFor(record)
    if (!fresh) return config
    return withFreshModels(config, fresh)?.config ?? config
  }

  /** Updates an already-live detached session when the cached agent-wide model catalog moved ahead. */
  syncDetachedCatalogModels(live: Live): void {
    if (live.connection || live.prepared || live.closing) return
    if (live.thread.session.status !== 'closed') return
    if (live.record.origin === 'subagent' || live.record.provider) return
    const fresh = this.cachedCatalogFor(live.record)
    if (!fresh) return
    const read = withFreshModels(live.thread.session.config, fresh)
    if (!read) return
    this.host.update(live, { config: this.host.withPendingModel(live, read.config) })
  }

  private applyFreshModels(target: Live, fresh: readonly ConfigOption[], readAt: number): void {
    target.modelsReadAt = readAt
    const read = withFreshModels(target.thread.session.config, fresh)
    if (!read) return
    if (target.connection) {
      for (const model of read.added) target.refreshedModels.add(model)
    }
    this.host.update(target, { config: this.host.withPendingModel(target, read.config) })
    if (!target.connection && target.saved) this.host.persist(target)
  }

  /** Propagates a refreshed catalog to other detached live and watched sessions in the same scope. */
  propagateFreshModels(
    agentId: AgentId,
    folder: string,
    fresh: readonly ConfigOption[],
    readAt: number | null,
    excludeSessionId?: string,
  ): void {
    if (fresh.length === 0) return
    const scopeKey = this.modelCatalogScopeKey(agentId, folder)
    for (const other of this.host.live.values()) {
      if (other.id === excludeSessionId || other.closing || other.prepared) continue
      if (other.connection || other.thread.session.status !== 'closed') continue
      if (other.record.origin === 'subagent' || other.record.provider) continue
      if (this.modelCatalogScopeKey(other.record.agentId, workDir(other.record)) !== scopeKey) {
        continue
      }
      if (readAt !== null) other.modelsReadAt = readAt
      const read = withFreshModels(other.thread.session.config, fresh)
      if (!read) continue
      this.host.update(other, { config: this.host.withPendingModel(other, read.config) })
      if (other.saved) this.host.persist(other)
    }
    for (const [watchedId, ports] of this.host.watchers) {
      if (watchedId === excludeSessionId || ports.size === 0 || this.host.live.has(watchedId))
        continue
      const record = this.host.records.get(watchedId)
      if (!record || record.origin === 'subagent' || record.provider) continue
      if (this.modelCatalogScopeKey(record.agentId, workDir(record)) !== scopeKey) continue
      void this.host
        .readHead(record)
        .catch(() => null)
        .then((stored) => {
          if (
            this.host.stopped() ||
            !stored ||
            this.host.live.has(watchedId) ||
            !this.host.records.has(watchedId)
          ) {
            return
          }
          const activePorts = this.host.watchers.get(watchedId)
          if (!activePorts || activePorts.size === 0) return
          const restored = this.host.deps.agents.restoreConfig(
            record.agentId,
            stored.session.config,
            record,
          )
          const read = withFreshModels(restored, fresh)
          if (!read) return
          const seq = (this.host.seqs.get(watchedId) ?? 0) + 1
          this.host.seqs.set(watchedId, seq)
          this.host.deps.events.patches(
            {
              sessionId: watchedId,
              seq,
              patches: [{ op: 'session.update', changes: { config: read.config } }],
            },
            [...activePorts],
          )
        })
    }
  }

  /** Reuses already-live or cached model catalog options when spawning a hidden probe is unsafe. */
  private reusableLiveCatalogFor(live: Live, scopeKey: string): readonly ConfigOption[] | null {
    if (live.record.provider) return null
    const refreshed = this.modelsRefreshed.get(scopeKey)
    if (refreshed && hasModelOption(refreshed.config)) return refreshed.config
    let fallback: readonly ConfigOption[] | null = null
    for (const other of this.host.live.values()) {
      if (
        other.id === live.id ||
        other.closing ||
        other.prepared ||
        other.record.origin === 'subagent' ||
        other.record.provider ||
        other.record.agentId !== live.record.agentId
      ) {
        continue
      }
      const config = other.thread.session.config
      if (!hasModelOption(config)) continue
      if (
        other.connection &&
        this.modelCatalogScopeKey(other.record.agentId, workDir(other.record)) === scopeKey
      ) {
        return config
      }
      if (!fallback || other.connection) fallback = config
    }
    if (fallback) return fallback
    const cached = this.cachedCatalogFor(live.record)
    return cached && hasModelOption(cached) ? cached : null
  }

  /**
   * Lists the models the agent offers now in a session that listed them when it attached, or
   * kept them when its agent was let go, read from a hidden session in its folder.
   */
  async refreshModels(sessionId: string): Promise<void> {
    this.host.assertRegistered(sessionId)
    if (this.host.recordOf(sessionId).origin === 'subagent') return
    const live = await this.host.revive(sessionId)
    if (live.prepared || live.closing) return
    if (!live.connection && live.thread.session.status !== 'closed') return
    if (live.modelsRead) return live.modelsRead
    const folder = workDir(live.record)
    const scopeKey = this.modelCatalogScopeKey(live.record.agentId, folder)
    if (
      harnessOf(live.record.agentId) === 'antigravity' &&
      this.host.activeTurnCount(live.record.agentId) > 0
    ) {
      // Avoid spawning a temporary `agy acp` process in the shared `appDataDir` while active
      // Antigravity turns or subagents are running; reuse live or cached options instead.
      const reusable = this.reusableLiveCatalogFor(live, scopeKey)
      if (reusable) this.applyFreshModels(live, reusable, this.host.now())
      return
    }
    const shared = live.record.provider ? undefined : this.modelsRefreshed.get(scopeKey)
    const sharedFresh = shared !== undefined && this.host.now() - shared.readAt < MODELS_FRESH_MS
    const ownFresh =
      live.modelsReadAt !== null && this.host.now() - live.modelsReadAt < MODELS_FRESH_MS
    if (sharedFresh || ownFresh) {
      const stale =
        (await this.host.deps.agents.hasStaleConfigOptions?.(live.record.agentId, folder)) === true
      if (live.closing || this.host.live.get(live.id) !== live) return
      if (live.modelsRead) return live.modelsRead
      if (!stale) {
        if (sharedFresh && shared) this.applyFreshModels(live, shared.config, shared.readAt)
        return
      }
    }
    live.modelsRead = this.readModels(live, scopeKey).finally(() => {
      live.modelsRead = null
    })
    return live.modelsRead
  }

  private async readModels(live: Live, scopeKey: string): Promise<void> {
    const agentId = live.record.agentId
    const hadProvider = live.record.provider !== undefined
    const folder = workDir(live.record)
    let inflight = hadProvider ? undefined : this.modelsReading.get(scopeKey)
    if (!inflight) {
      const read = this.host.deps.agents.readConfig(agentId, folder)
      if (!hadProvider) {
        inflight = read.finally(() => {
          if (this.modelsReading.get(scopeKey) === inflight) this.modelsReading.delete(scopeKey)
        })
        this.modelsReading.set(scopeKey, inflight)
      } else {
        inflight = read
      }
    }
    const fresh = await inflight
    if (!fresh) {
      if (live.record.agentId !== agentId) return
      if (harnessOf(agentId) === 'antigravity') {
        const reusable = this.reusableLiveCatalogFor(live, scopeKey)
        if (reusable && !live.closing && this.host.live.get(live.id) === live) {
          this.applyFreshModels(live, reusable, this.host.now())
          return
        }
      }
      live.modelsReadAt = this.host.now()
      return
    }
    let target: Live | null = live
    if (live.closing || this.host.live.get(live.id) !== live) {
      // External config changes can gracefully release and restart the backend process; revive if still present.
      if (
        !this.host.records.has(live.id) ||
        this.host.records.get(live.id)?.archivedAt !== undefined
      ) {
        const readAt = this.host.now()
        if (!hadProvider) {
          this.modelsRefreshed.set(scopeKey, { readAt, config: fresh })
          this.propagateFreshModels(agentId, folder, fresh, readAt)
        }
        return
      }
      target = await this.host.revive(live.id).catch(() => null)
      if (!target || target.closing) {
        const readAt = this.host.now()
        if (!hadProvider) {
          this.modelsRefreshed.set(scopeKey, { readAt, config: fresh })
          this.propagateFreshModels(agentId, folder, fresh, readAt)
        }
        return
      }
    }
    const readAt = this.host.now()
    if (!hadProvider) {
      this.modelsRefreshed.set(scopeKey, { readAt, config: fresh })
    }
    const sameTarget =
      target.record.agentId === agentId && (target.record.provider !== undefined) === hadProvider
    if (sameTarget) this.applyFreshModels(target, fresh, readAt)
    if (!hadProvider) {
      this.propagateFreshModels(agentId, folder, fresh, readAt, sameTarget ? target.id : undefined)
    }
  }

  /** Whether `value` is a model that a read again added to what the session's process listed. */
  listedAfterAttach(live: Live, option: ConfigOption, value: string | boolean): boolean {
    if (option.category !== 'model' || typeof value !== 'string') return false
    // Letting the agent go ends a session that was never saved, and a turn's work with it.
    return live.refreshedModels.has(value) && live.saved && this.host.holdReason(live) === null
  }

  /** Lets the session's agent go and attaches it again, which then lists what it offers now. */
  async attachAgain(live: Live, why = 'models listed again'): Promise<Live> {
    this.host.release(live, why)
    await this.host.releasing.get(live.id)
    const again = await this.host.revive(live.id)
    await this.host.attachClosed(again)
    return again
  }
}
