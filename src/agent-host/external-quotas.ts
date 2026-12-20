// Unified Agent Host registry aggregating external quota sources from both channels:
// 1. Tier 2 sandbox plugins declaring `extensions["sh.kettu"].quotaSource`
// 2. Model Providers with an explicit `quotaSpec` (`GET /v1/kettu/quotas` or custom GET URL)
//
// Maintains per-source throttled caching, in-flight deduplication, last-good fallback on failures,
// immediate eviction on plugin disable/uninstall or provider removal, and change notifications.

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
import type { Fetch } from './proxy-fetch'
import type { InstalledQuotaSource, PluginQuotaReadResult } from './plugin-runtime/quota-source'
import { readProviderQuotas } from './providers/quota'

interface CachedSourceEntry {
  cards: ExternalQuotaCard[]
  readAt: number | null
  error: string | null
  failed: boolean
  nextAllowedAt: number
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
  log(level: 'info' | 'warn', message: string): void
}

export class ExternalQuotaRegistry {
  private readonly cache = new Map<string, CachedSourceEntry>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly listeners = new Set<() => void>()
  private readonly now: () => number
  private updatedAt = 0

  constructor(private readonly deps: ExternalQuotaRegistryDeps) {
    this.now = deps.now ?? (() => Date.now())
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitChanged(): void {
    this.updatedAt = Math.max(this.now(), this.updatedAt + 1)
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Never allow one subscriber to break broadcasts.
      }
    }
  }

  private activePluginSources(): InstalledQuotaSource[] {
    return this.deps.pluginQuotaSources(this.deps.locale())
  }

  private activeQuotaProviders(): ModelProvider[] {
    return this.deps
      .listProviders()
      .filter((p) => p.quotaSpec != null && p.quotaSpec.mode !== 'off')
  }

  /**
   * Synchronizes cached entries against currently installed plugins and configured providers:
   * evicts cards belonging to uninstalled/disabled plugins or removed/disabled providers immediately.
   */
  reconcileSources(): void {
    const activeKeys = new Set<string>()
    for (const plugin of this.activePluginSources()) {
      const key = pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id)
      if (plugin.state !== 'disabled' && plugin.state !== 'needs_setup') {
        activeKeys.add(key)
      }
    }
    for (const provider of this.activeQuotaProviders()) {
      activeKeys.add(providerQuotaSourceKey(provider.id))
    }

    let removed = false
    for (const key of [...this.cache.keys()]) {
      if (!activeKeys.has(key)) {
        this.cache.delete(key)
        removed = true
      }
    }
    if (removed) {
      this.emitChanged()
    }
  }

  /** Returns the current in-memory external quota snapshot without triggering upstream requests. */
  snapshot(): ExternalQuotaSnapshot {
    const sources: ExternalQuotaSourceRef[] = []
    const cards: ExternalQuotaCard[] = []
    const activeKeys = new Set<string>()

    for (const plugin of this.activePluginSources()) {
      const sourceKey = pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id)
      const cached = this.cache.get(sourceKey)
      const reading = this.inFlight.has(sourceKey)
      const isRunnable = plugin.state === 'ready'
      if (isRunnable) activeKeys.add(sourceKey)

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
      activeKeys.add(sourceKey)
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

    // Evict stale keys lazily when reading snapshot if any slipped through.
    for (const key of [...this.cache.keys()]) {
      if (!activeKeys.has(key)) this.cache.delete(key)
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
    const force = input?.force === true
    const targetKey = input?.sourceKey?.trim() || null
    const now = this.now()
    const tasks: Promise<void>[] = []

    for (const plugin of this.activePluginSources()) {
      if (plugin.state !== 'ready') continue
      const sourceKey = pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id)
      if (targetKey && targetKey !== sourceKey) continue
      const cached = this.cache.get(sourceKey)
      if (!force && cached && cached.nextAllowedAt > now) continue
      tasks.push(
        this.runSourceRefresh(sourceKey, async () => {
          const result = await this.deps.readPluginQuota(
            plugin.pluginId,
            force ? 'manual' : 'open',
            force,
          )
          this.applyResult(sourceKey, plugin.minRefreshSeconds, result)
        }),
      )
    }

    for (const provider of this.activeQuotaProviders()) {
      const sourceKey = providerQuotaSourceKey(provider.id)
      if (targetKey && targetKey !== sourceKey) continue
      const cached = this.cache.get(sourceKey)
      if (!force && cached && cached.nextAllowedAt > now) continue
      tasks.push(
        this.runSourceRefresh(sourceKey, async () => {
          const apiKey = this.deps.providerSecretKey(provider.id)
          const res = await readProviderQuotas(
            provider,
            apiKey,
            this.deps.fetchFn ?? fetch,
            this.now(),
          )
          if (!res) return
          if (res.ok) {
            this.applyResult(sourceKey, EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds, {
              ok: true,
              cards: res.cards,
              nextRefreshSeconds: res.nextRefreshSeconds,
              readAt: res.readAt,
            })
          } else {
            this.applyResult(sourceKey, EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds, {
              ok: false,
              code: 'failed',
              error: res.error,
            })
          }
        }),
      )
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks)
    }
    return this.snapshot()
  }

  /** Called when a `quotaSource` plugin invokes `kettu.call('quota.invalidate')`. */
  invalidatePlugin(pluginId: string): void {
    const plugin = this.activePluginSources().find((p) => p.pluginId === pluginId)
    if (!plugin || plugin.state !== 'ready') return
    const sourceKey = pluginQuotaSourceKey(plugin.pluginId, plugin.decl.id)
    const cached = this.cache.get(sourceKey)
    if (cached) cached.nextAllowedAt = 0
    void this.runSourceRefresh(sourceKey, async () => {
      const result = await this.deps.readPluginQuota(plugin.pluginId, 'invalidate', true)
      this.applyResult(sourceKey, plugin.minRefreshSeconds, result)
    })
  }

  private runSourceRefresh(sourceKey: string, runner: () => Promise<void>): Promise<void> {
    const existing = this.inFlight.get(sourceKey)
    if (existing) return existing
    const p = (async () => {
      this.emitChanged()
      try {
        await runner()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.deps.log('warn', `External quota refresh failed for ${sourceKey}: ${message}`)
        const prev = this.cache.get(sourceKey)
        const now = this.now()
        this.cache.set(sourceKey, {
          cards: prev?.cards ?? [],
          readAt: prev?.readAt ?? null,
          error: message.slice(0, EXTERNAL_QUOTA_LIMITS.maxErrorChars),
          failed: true,
          nextAllowedAt: now + EXTERNAL_QUOTA_LIMITS.minRefreshSeconds * 1_000,
        })
      } finally {
        this.inFlight.delete(sourceKey)
        this.emitChanged()
      }
    })()
    this.inFlight.set(sourceKey, p)
    return p
  }

  private applyResult(
    sourceKey: string,
    minRefreshSeconds: number,
    result: PluginQuotaReadResult,
  ): void {
    const prev = this.cache.get(sourceKey)
    const now = this.now()
    if (result.ok) {
      const intervalSec = Math.max(
        minRefreshSeconds,
        result.nextRefreshSeconds ?? minRefreshSeconds,
      )
      this.cache.set(sourceKey, {
        cards: result.cards,
        readAt: result.readAt,
        error: null,
        failed: false,
        nextAllowedAt: now + intervalSec * 1_000,
      })
      return
    }
    // Preserve last known cards on failure so the UI dims them with a retry action rather than zeroing out.
    this.cache.set(sourceKey, {
      cards: prev?.cards ?? [],
      readAt: prev?.readAt ?? null,
      error: result.error,
      failed: true,
      nextAllowedAt: now + EXTERNAL_QUOTA_LIMITS.minRefreshSeconds * 1_000,
    })
  }
}
