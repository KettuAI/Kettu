// Unified Agent Host registry aggregating external quota sources from both channels:
// 1. Tier 2 sandbox plugins declaring `extensions["sh.kettu"].quotaSource`
// 2. Model Providers with an explicit `quotaSpec` (`GET /v1/kettu/quotas` or custom GET URL)
//
// Maintains per-source throttled caching, automatic scheduled polling (`max(minRefreshSeconds,
// nextRefreshSeconds)`), exponential failure backoff, in-flight deduplication, last-good fallback
// on failures, immediate eviction/timer cleanup on disable/uninstall/reconfig/dispose, and change
// notifications.

import {
  EXTERNAL_QUOTA_LIMITS,
  pluginQuotaSourceKey,
  providerQuotaSourceKey,
  type ExternalQuotaCard,
  type ExternalQuotaRefreshInput,
  type ExternalQuotaSnapshot,
  type ExternalQuotaSourceRef,
} from '@shared/external-quotas'
import type { ModelProvider } from '@shared/providers'
import { hostFetch } from './network'
import { externalQuotaBroadcastKey } from './agent-manager/status-dedup'
import type { Fetch } from './proxy-fetch'
import type { InstalledQuotaSource, PluginQuotaReadResult } from './plugin-runtime/quota-source'
import { unconfirmedKeyError } from './providers/library'
import { readProviderQuotas } from './providers/quota'

interface CachedSourceEntry {
  cards: ExternalQuotaCard[]
  readAt: number | null
  error: string | null
  failed: boolean
  nextAllowedAt: number
  /** Consecutive failed reads (reset to 0 on success) for exponential failure backoff. */
  consecutiveFailures: number
  /** Timestamp (`now`) when the latest read settled, used to recompute timers on reconfig. */
  settledAt: number
  /** Clamped `nextRefreshSeconds` reported by the latest successful read, if any. */
  requestedNextRefreshSeconds?: number
  /** Clamped `minRefreshSeconds` effective when `nextAllowedAt` was computed. */
  minRefreshSeconds: number
  /** Config fingerprint for detecting provider endpoint/auth/quotaSpec reconfiguration. */
  configSignature: string
}

interface ScheduledPoll {
  timer: ReturnType<typeof setTimeout>
  minRefreshSeconds: number
  configSignature: string
}

interface InFlightRefresh {
  promise: Promise<void>
  minRefreshSeconds: number
  configSignature: string
}

interface RunnableSourceDescriptor {
  sourceKey: string
  kind: 'plugin' | 'provider'
  minRefreshSeconds: number
  configSignature: string
  plugin?: InstalledQuotaSource
  provider?: ModelProvider
}

const MAX_BACKOFF_EXPONENT = 16

function clampRefreshSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds
  return Math.min(
    EXTERNAL_QUOTA_LIMITS.maxRefreshSeconds,
    Math.max(EXTERNAL_QUOTA_LIMITS.minRefreshSeconds, Math.round(seconds)),
  )
}

function computeFailureBackoffSeconds(
  minRefreshSeconds: number,
  consecutiveFailures: number,
): number {
  const baseSec = clampRefreshSeconds(minRefreshSeconds)
  const exp = Math.max(1, Math.min(consecutiveFailures, MAX_BACKOFF_EXPONENT))
  return Math.min(EXTERNAL_QUOTA_LIMITS.maxRefreshSeconds, baseSec * 2 ** exp)
}

function providerConfigSignature(provider: ModelProvider): string {
  const spec = provider.quotaSpec
  const endpoints = Object.entries(provider.endpoints ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const headers = Object.entries(provider.headers ?? {}).sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify({
    mode: spec?.mode ?? null,
    url: spec?.url?.trim() ?? null,
    authKind: provider.authKind,
    keySet: provider.key?.set ?? false,
    keyUnconfirmed: provider.key?.unconfirmed ?? false,
    keyLast4: provider.key?.last4 ?? null,
    endpoints,
    headers,
  })
}

/** Schedules and cancels the registry's poll timers. */
export interface ExternalQuotaPollTimers {
  set(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>
  clear(timer: ReturnType<typeof setTimeout>): void
}

// Looks the timer functions up on each call, so fake timers installed later still apply.
const GLOBAL_POLL_TIMERS: ExternalQuotaPollTimers = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (timer) => clearTimeout(timer),
}

export interface ExternalQuotaRegistryDeps {
  locale(): string
  pluginQuotaSources(locale: string): InstalledQuotaSource[]
  readPluginQuota(
    pluginId: string,
    reason: 'open' | 'manual' | 'poll' | 'invalidate',
    force: boolean,
  ): Promise<PluginQuotaReadResult>
  listProviders(): ModelProvider[]
  providerSecretKey(providerId: string): string | null
  fetchFn?: Fetch
  now?: () => number
  /** Defaults to the global setTimeout and clearTimeout. */
  pollTimers?: ExternalQuotaPollTimers
  log(level: 'info' | 'warn', message: string): void
}

export class ExternalQuotaRegistry {
  private readonly cache = new Map<string, CachedSourceEntry>()
  private readonly inFlight = new Map<string, InFlightRefresh>()
  private readonly pendingInvalidations = new Set<string>()
  private readonly pollTimers = new Map<string, ScheduledPoll>()
  private readonly sourceGenerations = new Map<string, number>()
  private readonly listeners = new Set<() => void>()
  private readonly now: () => number
  private readonly timers: ExternalQuotaPollTimers
  private updatedAt = 0
  private lastEmittedContent: string | null = null
  private started = false
  private disposed = false

  constructor(private readonly deps: ExternalQuotaRegistryDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.timers = deps.pollTimers ?? GLOBAL_POLL_TIMERS
  }

  /** Starts automatic scheduled polling for currently runnable external quota sources. */
  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    this.reconcileSources()
  }

  /** Cancels all scheduled poll timers and prevents any further polling or broadcasts. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.started = false
    for (const scheduled of this.pollTimers.values()) {
      this.timers.clear(scheduled.timer)
    }
    this.pollTimers.clear()
    this.inFlight.clear()
    this.pendingInvalidations.clear()
    this.sourceGenerations.clear()
    this.listeners.clear()
  }

  onChange(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitChanged(): void {
    if (this.disposed) return
    const snapshot = this.snapshot()
    const settledStates = new Map<string, ExternalQuotaSourceRef['state']>()
    for (const source of snapshot.sources) {
      if (source.state !== 'reading') continue
      const cached = this.cache.get(source.sourceKey)
      settledStates.set(source.sourceKey, cached?.failed ? 'error' : 'ready')
    }
    const contentKey = externalQuotaBroadcastKey(snapshot, settledStates)
    if (contentKey === this.lastEmittedContent) return
    this.lastEmittedContent = contentKey
    this.updatedAt = Math.max(this.now(), this.updatedAt + 1)
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Never allow one subscriber to break broadcasts.
      }
    }
  }

  private generationOf(sourceKey: string): number {
    return this.sourceGenerations.get(sourceKey) ?? 0
  }

  private bumpGeneration(sourceKey: string): number {
    const next = this.generationOf(sourceKey) + 1
    this.sourceGenerations.set(sourceKey, next)
    return next
  }

  private isStaleRun(sourceKey: string, generation: number): boolean {
    return this.disposed || this.generationOf(sourceKey) !== generation
  }

  private cancelPollTimer(sourceKey: string): void {
    const existing = this.pollTimers.get(sourceKey)
    if (!existing) return
    this.timers.clear(existing.timer)
    this.pollTimers.delete(sourceKey)
  }

  private schedulePoll(
    sourceKey: string,
    delayMs: number,
    minRefreshSeconds: number,
    configSignature: string,
  ): void {
    this.cancelPollTimer(sourceKey)
    if (this.disposed) return
    const clampedDelayMs = Math.max(0, Math.round(delayMs))
    const timer = this.timers.set(() => {
      if (this.pollTimers.get(sourceKey)?.timer === timer) {
        this.pollTimers.delete(sourceKey)
      }
      this.onPollTimer(sourceKey)
    }, clampedDelayMs)
    timer.unref?.()
    this.pollTimers.set(sourceKey, {
      timer,
      minRefreshSeconds,
      configSignature,
    })
  }

  private activePluginSources(): InstalledQuotaSource[] {
    return this.deps.pluginQuotaSources(this.deps.locale())
  }

  private activeQuotaProviders(): ModelProvider[] {
    return this.deps
      .listProviders()
      .filter((p) => p.quotaSpec != null && p.quotaSpec.mode !== 'off')
  }

  private findRunnableSource(sourceKey: string): RunnableSourceDescriptor | null {
    for (const plugin of this.activePluginSources()) {
      if (pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id) !== sourceKey) continue
      if (plugin.state !== 'ready') return null
      return {
        sourceKey,
        kind: 'plugin',
        minRefreshSeconds: clampRefreshSeconds(plugin.minRefreshSeconds),
        configSignature: '',
        plugin,
      }
    }
    for (const provider of this.activeQuotaProviders()) {
      if (providerQuotaSourceKey(provider.id) !== sourceKey) continue
      return {
        sourceKey,
        kind: 'provider',
        minRefreshSeconds: EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds,
        configSignature: providerConfigSignature(provider),
        provider,
      }
    }
    return null
  }

  private isPluginInErrorState(sourceKey: string): boolean {
    for (const plugin of this.activePluginSources()) {
      if (pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id) === sourceKey) {
        return plugin.state === 'error'
      }
    }
    return false
  }

  private evictInactiveSource(sourceKey: string): boolean {
    this.cancelPollTimer(sourceKey)
    this.pendingInvalidations.delete(sourceKey)
    if (this.isPluginInErrorState(sourceKey)) return false
    return this.cache.delete(sourceKey)
  }

  private onPollTimer(sourceKey: string): void {
    if (this.disposed) return
    // Never overlap an already in-flight refresh (e.g. open/manual/invalidate).
    if (this.inFlight.has(sourceKey)) return

    const live = this.findRunnableSource(sourceKey)
    if (!live) {
      if (this.evictInactiveSource(sourceKey)) {
        this.emitChanged()
      }
      return
    }

    if (live.kind === 'plugin' && live.plugin) {
      const plugin = live.plugin
      void this.runSourceRefresh(
        sourceKey,
        live.minRefreshSeconds,
        live.configSignature,
        () => this.deps.readPluginQuota(plugin.pluginId, 'poll', false),
        { silent: true },
      )
      return
    }

    if (live.kind === 'provider' && live.provider) {
      const provider = live.provider
      void this.runSourceRefresh(
        sourceKey,
        live.minRefreshSeconds,
        live.configSignature,
        () => this.readProvider(provider),
        { silent: true },
      )
    }
  }

  private async readProvider(provider: ModelProvider): Promise<PluginQuotaReadResult | null> {
    if (provider.key?.unconfirmed) {
      return { ok: false, code: 'failed', error: unconfirmedKeyError(provider.name).message }
    }
    const apiKey = this.deps.providerSecretKey(provider.id)
    const res = await readProviderQuotas(
      provider,
      apiKey,
      this.deps.fetchFn ?? hostFetch,
      this.now(),
    )
    if (!res) return null
    if (res.ok) {
      return {
        ok: true,
        cards: res.cards,
        ...(res.nextRefreshSeconds !== undefined
          ? { nextRefreshSeconds: res.nextRefreshSeconds }
          : {}),
        readAt: res.readAt,
      }
    }
    return {
      ok: false,
      code: 'failed',
      error: res.error,
    }
  }

  /**
   * Synchronizes cached entries and poll timers against currently installed plugins and configured
   * providers: evicts cards and cancels timers for uninstalled/disabled sources immediately, and
   * updates schedules when a source is reconfigured.
   */
  reconcileSources(): void {
    if (this.disposed) return

    const now = this.now()
    const cacheableKeys = new Set<string>()
    const runnable = new Map<string, RunnableSourceDescriptor>()

    for (const plugin of this.activePluginSources()) {
      const key = pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id)
      if (plugin.state !== 'disabled' && plugin.state !== 'needs_setup') {
        cacheableKeys.add(key)
      }
      if (plugin.state === 'ready') {
        runnable.set(key, {
          sourceKey: key,
          kind: 'plugin',
          minRefreshSeconds: clampRefreshSeconds(plugin.minRefreshSeconds),
          configSignature: '',
          plugin,
        })
      }
    }
    for (const provider of this.activeQuotaProviders()) {
      const key = providerQuotaSourceKey(provider.id)
      cacheableKeys.add(key)
      runnable.set(key, {
        sourceKey: key,
        kind: 'provider',
        minRefreshSeconds: EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds,
        configSignature: providerConfigSignature(provider),
        provider,
      })
    }

    let changed = false

    for (const key of [...this.pollTimers.keys()]) {
      if (!runnable.has(key)) {
        this.cancelPollTimer(key)
      }
    }
    for (const key of [...this.pendingInvalidations]) {
      if (!runnable.has(key)) {
        this.pendingInvalidations.delete(key)
      }
    }
    for (const key of [...this.inFlight.keys()]) {
      if (!runnable.has(key)) {
        this.bumpGeneration(key)
        this.inFlight.delete(key)
        changed = true
      }
    }
    for (const key of [...this.cache.keys()]) {
      if (!cacheableKeys.has(key)) {
        this.bumpGeneration(key)
        this.cache.delete(key)
        changed = true
      }
    }

    for (const desc of runnable.values()) {
      const { sourceKey, minRefreshSeconds, configSignature } = desc
      const cached = this.cache.get(sourceKey)
      const scheduled = this.pollTimers.get(sourceKey)
      const inFlight = this.inFlight.get(sourceKey)
      const prevConfigSignature =
        cached?.configSignature ?? scheduled?.configSignature ?? inFlight?.configSignature
      const configChanged =
        prevConfigSignature !== undefined && prevConfigSignature !== configSignature

      if (configChanged) {
        const hadActivity =
          scheduled !== undefined || cached !== undefined || inFlight !== undefined
        this.cancelPollTimer(sourceKey)
        this.pendingInvalidations.delete(sourceKey)
        this.bumpGeneration(sourceKey)
        if (this.inFlight.delete(sourceKey)) changed = true
        if (this.cache.delete(sourceKey)) changed = true
        if (this.started || hadActivity) {
          this.schedulePoll(
            sourceKey,
            minRefreshSeconds * 1_000,
            minRefreshSeconds,
            configSignature,
          )
        }
        continue
      }

      const prevMinRefresh =
        cached?.minRefreshSeconds ?? scheduled?.minRefreshSeconds ?? inFlight?.minRefreshSeconds
      if (prevMinRefresh !== undefined && prevMinRefresh !== minRefreshSeconds) {
        if (cached) {
          cached.minRefreshSeconds = minRefreshSeconds
          const intervalSec = cached.failed
            ? computeFailureBackoffSeconds(
                minRefreshSeconds,
                Math.max(1, cached.consecutiveFailures),
              )
            : Math.max(minRefreshSeconds, cached.requestedNextRefreshSeconds ?? minRefreshSeconds)
          cached.nextAllowedAt = cached.settledAt + intervalSec * 1_000
          if (!inFlight && (this.started || scheduled !== undefined)) {
            this.schedulePoll(
              sourceKey,
              Math.max(0, cached.nextAllowedAt - now),
              minRefreshSeconds,
              configSignature,
            )
          }
        } else if (scheduled && !inFlight) {
          this.schedulePoll(
            sourceKey,
            minRefreshSeconds * 1_000,
            minRefreshSeconds,
            configSignature,
          )
        }
        continue
      }

      if (this.started && !inFlight && !scheduled) {
        const delayMs = cached ? Math.max(0, cached.nextAllowedAt - now) : minRefreshSeconds * 1_000
        this.schedulePoll(sourceKey, delayMs, minRefreshSeconds, configSignature)
      }
    }

    if (changed) {
      this.emitChanged()
    }
  }

  /** Returns the current in-memory external quota snapshot without triggering upstream requests. */
  snapshot(): ExternalQuotaSnapshot {
    const sources: ExternalQuotaSourceRef[] = []
    const cards: ExternalQuotaCard[] = []
    const cacheableKeys = new Set<string>()
    const runnableKeys = new Set<string>()

    for (const plugin of this.activePluginSources()) {
      const sourceKey = pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id)
      const isRunnable = plugin.state === 'ready'
      const isCacheable = plugin.state !== 'disabled' && plugin.state !== 'needs_setup'
      if (isCacheable) cacheableKeys.add(sourceKey)
      if (isRunnable) runnableKeys.add(sourceKey)
      const cached = isCacheable ? this.cache.get(sourceKey) : undefined
      const reading = this.inFlight.has(sourceKey)

      const effectiveState: ExternalQuotaSourceRef['state'] =
        plugin.state === 'disabled' || plugin.state === 'needs_setup'
          ? plugin.state
          : reading
            ? 'reading'
            : plugin.state === 'error' || cached?.failed
              ? 'error'
              : 'ready'

      sources.push({
        sourceKey,
        kind: 'plugin',
        id: plugin.decl.id,
        pluginId: plugin.pluginId,
        title: plugin.title,
        description: plugin.description,
        state: effectiveState,
        readAt: cached?.readAt ?? null,
        error:
          plugin.state === 'error'
            ? (cached?.error ?? 'Plugin stopped after repeated errors.')
            : (cached?.error ?? null),
        minRefreshSeconds: plugin.minRefreshSeconds,
      })

      if (isRunnable && cached) {
        for (const card of cached.cards) {
          cards.push(cached.failed ? { ...card, state: 'error', error: cached.error } : card)
        }
      }
    }

    for (const provider of this.activeQuotaProviders()) {
      const sourceKey = providerQuotaSourceKey(provider.id)
      cacheableKeys.add(sourceKey)
      runnableKeys.add(sourceKey)
      const cached = this.cache.get(sourceKey)
      const reading = this.inFlight.has(sourceKey)

      sources.push({
        sourceKey,
        kind: 'provider',
        id: provider.id,
        providerId: provider.id,
        title: provider.name,
        description: null,
        state: reading ? 'reading' : cached?.failed ? 'error' : 'ready',
        readAt: cached?.readAt ?? null,
        error: cached?.error ?? null,
        minRefreshSeconds: EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds,
      })

      if (cached) {
        for (const card of cached.cards) {
          cards.push(cached.failed ? { ...card, state: 'error', error: cached.error } : card)
        }
      }
    }

    // Evict stale keys and cancel orphaned timers lazily when reading snapshot if any slipped through.
    for (const key of [...this.cache.keys()]) {
      if (!cacheableKeys.has(key)) this.cache.delete(key)
    }
    for (const key of [...this.pollTimers.keys()]) {
      if (!runnableKeys.has(key)) this.cancelPollTimer(key)
    }
    for (const key of [...this.pendingInvalidations]) {
      if (!runnableKeys.has(key)) this.pendingInvalidations.delete(key)
    }

    return {
      sources,
      cards,
      updatedAt: this.updatedAt,
    }
  }

  /**
   * Triggers a throttled (or forced) refresh of one or all runnable external quota sources
   * and returns the updated snapshot.
   */
  async refresh(input?: ExternalQuotaRefreshInput): Promise<ExternalQuotaSnapshot> {
    if (this.disposed) return this.snapshot()
    const force = input?.force === true
    const targetKey = input?.sourceKey?.trim() || null
    const now = this.now()
    const tasks: Promise<void>[] = []

    for (const plugin of this.activePluginSources()) {
      if (plugin.state !== 'ready') continue
      const sourceKey = pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id)
      if (targetKey && targetKey !== sourceKey) continue
      const minRefreshSeconds = clampRefreshSeconds(plugin.minRefreshSeconds)
      const inFlight = this.inFlight.get(sourceKey)
      if (inFlight) {
        tasks.push(inFlight.promise)
        continue
      }
      const cached = this.cache.get(sourceKey)
      if (!force && cached && cached.nextAllowedAt > now) {
        if (!this.pollTimers.has(sourceKey)) {
          this.schedulePoll(
            sourceKey,
            Math.max(0, cached.nextAllowedAt - now),
            minRefreshSeconds,
            '',
          )
        }
        continue
      }
      tasks.push(
        this.runSourceRefresh(sourceKey, minRefreshSeconds, '', () =>
          this.deps.readPluginQuota(plugin.pluginId, force ? 'manual' : 'open', force),
        ),
      )
    }

    for (const provider of this.activeQuotaProviders()) {
      const sourceKey = providerQuotaSourceKey(provider.id)
      if (targetKey && targetKey !== sourceKey) continue
      const minRefreshSeconds = EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds
      const configSignature = providerConfigSignature(provider)
      const inFlight = this.inFlight.get(sourceKey)
      if (inFlight) {
        tasks.push(inFlight.promise)
        continue
      }
      const cached = this.cache.get(sourceKey)
      if (!force && cached && cached.nextAllowedAt > now) {
        if (!this.pollTimers.has(sourceKey)) {
          this.schedulePoll(
            sourceKey,
            Math.max(0, cached.nextAllowedAt - now),
            minRefreshSeconds,
            configSignature,
          )
        }
        continue
      }
      tasks.push(
        this.runSourceRefresh(sourceKey, minRefreshSeconds, configSignature, () =>
          this.readProvider(provider),
        ),
      )
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks)
    }
    return this.snapshot()
  }

  /** Called when a `quotaSource` plugin invokes `kettu.call('quota.invalidate')`. */
  invalidatePlugin(pluginId: string): void {
    if (this.disposed) return
    const plugin = this.activePluginSources().find((p) => p.pluginId === pluginId)
    if (!plugin || plugin.state !== 'ready') return
    const sourceKey = pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id)
    const cached = this.cache.get(sourceKey)
    if (cached) cached.nextAllowedAt = 0
    if (this.inFlight.has(sourceKey)) {
      this.pendingInvalidations.add(sourceKey)
      return
    }
    void this.runSourceRefresh(sourceKey, clampRefreshSeconds(plugin.minRefreshSeconds), '', () =>
      this.deps.readPluginQuota(plugin.pluginId, 'invalidate', true),
    )
  }

  private startPendingInvalidation(sourceKey: string): boolean {
    if (this.disposed) return false
    const live = this.findRunnableSource(sourceKey)
    if (!live || live.kind !== 'plugin' || !live.plugin) return false
    const cached = this.cache.get(sourceKey)
    if (cached) cached.nextAllowedAt = 0
    const plugin = live.plugin
    void this.runSourceRefresh(sourceKey, live.minRefreshSeconds, '', () =>
      this.deps.readPluginQuota(plugin.pluginId, 'invalidate', true),
    )
    return true
  }

  private runSourceRefresh(
    sourceKey: string,
    minRefreshSeconds: number,
    configSignature: string,
    runner: () => Promise<PluginQuotaReadResult | null>,
    options?: { silent?: boolean },
  ): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const existing = this.inFlight.get(sourceKey)
    if (existing) return existing.promise

    // Cancel any pending poll timer so a scheduled tick never overlaps an in-flight read.
    this.cancelPollTimer(sourceKey)
    const generation = this.generationOf(sourceKey)

    let finish!: () => void
    const promise = new Promise<void>((resolve) => {
      finish = resolve
    })

    const entry: InFlightRefresh = {
      promise,
      minRefreshSeconds,
      configSignature,
    }

    // Register before invoking runner() so re-entrant invalidatePlugin() sees the active read.
    this.inFlight.set(sourceKey, entry)

    void (async () => {
      try {
        const result = await runner()
        if (this.isStaleRun(sourceKey, generation)) return
        const live = this.findRunnableSource(sourceKey)
        if (!live) {
          this.evictInactiveSource(sourceKey)
          return
        }
        if (live.configSignature !== configSignature) {
          this.cache.delete(sourceKey)
          this.schedulePoll(
            sourceKey,
            live.minRefreshSeconds * 1_000,
            live.minRefreshSeconds,
            live.configSignature,
          )
          return
        }
        if (result !== null) {
          this.applyResult(sourceKey, live.minRefreshSeconds, live.configSignature, result)
        }
      } catch (error) {
        if (this.isStaleRun(sourceKey, generation)) return
        const message = error instanceof Error ? error.message : String(error)
        this.deps.log('warn', `External quota refresh failed for ${sourceKey}: ${message}`)
        const live = this.findRunnableSource(sourceKey)
        if (!live) {
          this.evictInactiveSource(sourceKey)
          return
        }
        if (live.configSignature !== configSignature) {
          this.cache.delete(sourceKey)
          this.schedulePoll(
            sourceKey,
            live.minRefreshSeconds * 1_000,
            live.minRefreshSeconds,
            live.configSignature,
          )
          return
        }
        this.recordFailure(sourceKey, live.minRefreshSeconds, live.configSignature, message)
      } finally {
        if (this.inFlight.get(sourceKey) === entry) {
          this.inFlight.delete(sourceKey)
        }
        const stale = this.isStaleRun(sourceKey, generation)
        const revalidate = !stale && this.pendingInvalidations.delete(sourceKey)
        if (revalidate && this.startPendingInvalidation(sourceKey)) {
          // Follow-up runSourceRefresh emitted the transition to 'reading'.
        } else if (!stale) {
          this.emitChanged()
        }
        finish()
      }
    })()

    if (
      !options?.silent &&
      this.inFlight.get(sourceKey) === entry &&
      !this.isStaleRun(sourceKey, generation)
    ) {
      this.emitChanged()
    }
    return promise
  }

  private applyResult(
    sourceKey: string,
    minRefreshSeconds: number,
    configSignature: string,
    result: PluginQuotaReadResult,
  ): void {
    const now = this.now()
    const clampedMin = clampRefreshSeconds(minRefreshSeconds)
    if (result.ok) {
      const clampedNext =
        result.nextRefreshSeconds !== undefined
          ? clampRefreshSeconds(result.nextRefreshSeconds)
          : undefined
      const intervalSec = Math.max(clampedMin, clampedNext ?? clampedMin)
      this.cache.set(sourceKey, {
        cards: result.cards,
        readAt: result.readAt,
        error: null,
        failed: false,
        nextAllowedAt: now + intervalSec * 1_000,
        consecutiveFailures: 0,
        settledAt: now,
        ...(clampedNext !== undefined ? { requestedNextRefreshSeconds: clampedNext } : {}),
        minRefreshSeconds: clampedMin,
        configSignature,
      })
      this.schedulePoll(sourceKey, intervalSec * 1_000, clampedMin, configSignature)
      return
    }
    if (
      result.code === 'disabled' ||
      result.code === 'needs_setup' ||
      result.code === 'not_found'
    ) {
      this.cancelPollTimer(sourceKey)
      this.pendingInvalidations.delete(sourceKey)
      this.cache.delete(sourceKey)
      return
    }
    this.recordFailure(sourceKey, clampedMin, configSignature, result.error)
  }

  private recordFailure(
    sourceKey: string,
    minRefreshSeconds: number,
    configSignature: string,
    rawError: string,
  ): void {
    const prev = this.cache.get(sourceKey)
    const now = this.now()
    const clampedMin = clampRefreshSeconds(minRefreshSeconds)
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1
    const backoffSec = computeFailureBackoffSeconds(clampedMin, consecutiveFailures)
    // Preserve last known cards on failure so the UI dims them with a retry action rather than zeroing out.
    this.cache.set(sourceKey, {
      cards: prev?.cards ?? [],
      readAt: prev?.readAt ?? null,
      error: rawError.slice(0, EXTERNAL_QUOTA_LIMITS.maxErrorChars),
      failed: true,
      nextAllowedAt: now + backoffSec * 1_000,
      consecutiveFailures,
      settledAt: now,
      minRefreshSeconds: clampedMin,
      configSignature,
    })
    this.schedulePoll(sourceKey, backoffSec * 1_000, clampedMin, configSignature)
  }
}
