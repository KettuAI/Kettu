// Pure memory provider routing patch builders and serialized client-side mutation coordinator.
// Shared across the agent host and clients so default provider edits, per-layer override edits,
// and degraded-layer resets never overwrite one another under rapid or concurrent updates.

import type {
  MemoryBackendId,
  MemoryLayer,
  MemoryLayerOverrides,
  MemoryProvidersConfig,
  MemoryProvidersPatch,
  MemoryProvidersUpdate,
  PluginMemoryBackendInfo,
} from './memory'
import { BUILTIN_MEMORY_BACKEND_ID, MEMORY_LAYERS } from './plugin-memory'

/** Returns a sanitized copy of `raw` containing only explicit non-nullish layer overrides. */
export function cleanMemoryLayerOverrides(
  raw: MemoryLayerOverrides | undefined,
): MemoryLayerOverrides {
  const out: MemoryLayerOverrides = {}
  if (!raw) return out
  for (const layer of MEMORY_LAYERS) {
    const value = raw[layer]
    if (value) out[layer] = value
  }
  return out
}

/** Returns a defensive copy of `config`, omitting `layerOverrides` when empty. */
export function cloneMemoryProvidersConfig(config: MemoryProvidersConfig): MemoryProvidersConfig {
  const overrides = cleanMemoryLayerOverrides(config.layerOverrides)
  return Object.keys(overrides).length > 0
    ? { defaultBackend: config.defaultBackend, layerOverrides: overrides }
    : { defaultBackend: config.defaultBackend }
}

/** Structural equality check for two normalized `MemoryProvidersConfig` objects. */
export function memoryProvidersEqual(a: MemoryProvidersConfig, b: MemoryProvidersConfig): boolean {
  if (a.defaultBackend !== b.defaultBackend) return false
  for (const layer of MEMORY_LAYERS) {
    if ((a.layerOverrides?.[layer] ?? null) !== (b.layerOverrides?.[layer] ?? null)) return false
  }
  return true
}

/**
 * Merges an incremental `MemoryProvidersPatch` onto `current` without touching omitted fields.
 * A layer override set to `null` clears that override; `undefined` leaves it untouched.
 */
export function applyMemoryProvidersPatch(
  current: MemoryProvidersConfig,
  patch: MemoryProvidersPatch,
): MemoryProvidersConfig {
  const defaultBackend = patch.defaultBackend ?? current.defaultBackend
  const overrides = cleanMemoryLayerOverrides(current.layerOverrides)
  if (patch.layerOverrides) {
    for (const layer of MEMORY_LAYERS) {
      if (!Object.prototype.hasOwnProperty.call(patch.layerOverrides, layer)) continue
      const value = patch.layerOverrides[layer]
      if (value === undefined) continue
      if (value === null) delete overrides[layer]
      else overrides[layer] = value
    }
  }
  return Object.keys(overrides).length > 0
    ? { defaultBackend, layerOverrides: overrides }
    : { defaultBackend }
}

/** Metadata returned when selecting a partial-layer plugin in the Default provider selector. */
export interface RoutedPartialBackend {
  backend: PluginMemoryBackendInfo
  layers: MemoryLayer[]
}

/** Planned `memory.setProviders` mutation carrying both full fallback fields and minimal patch. */
export interface PlannedMemoryProviderChange<TMeta = undefined> {
  next: MemoryProvidersConfig
  patch: MemoryProvidersPatch
  request: MemoryProvidersConfig & { patch: MemoryProvidersPatch }
  meta: TMeta
}

function findBackend(
  backends: readonly PluginMemoryBackendInfo[] | undefined,
  backendId: MemoryBackendId,
): PluginMemoryBackendInfo | null {
  if (backendId === BUILTIN_MEMORY_BACKEND_ID || !backends) return null
  return backends.find((item) => item.id === backendId) ?? null
}

/**
 * Builds the next config and minimal patch when choosing `selected` in the Default provider
 * selector. Partial-layer plugins are routed into `layerOverrides` for their supported layers so
 * unsupported layers stay on the default backend without disturbing unrelated layer overrides.
 */
export function buildDefaultProviderChange(
  current: MemoryProvidersConfig,
  selected: MemoryBackendId,
  backends: readonly PluginMemoryBackendInfo[],
): PlannedMemoryProviderChange<RoutedPartialBackend | null> {
  if (selected === BUILTIN_MEMORY_BACKEND_ID) {
    const patch: MemoryProvidersPatch = { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
    const next = applyMemoryProvidersPatch(current, patch)
    return { next, patch, request: { ...next, patch }, meta: null }
  }
  const backend = findBackend(backends, selected)
  const coversAllLayers =
    backend !== null && MEMORY_LAYERS.every((layer) => backend.layers.includes(layer))
  if (backend && !coversAllLayers) {
    const layerOverrides: MemoryLayerOverrides = {}
    for (const layer of backend.layers) {
      layerOverrides[layer] = backend.id
    }
    const patch: MemoryProvidersPatch =
      current.defaultBackend === backend.id
        ? { defaultBackend: BUILTIN_MEMORY_BACKEND_ID, layerOverrides }
        : { layerOverrides }
    const next = applyMemoryProvidersPatch(current, patch)
    return {
      next,
      patch,
      request: { ...next, patch },
      meta: { backend, layers: [...backend.layers] },
    }
  }
  const patch: MemoryProvidersPatch = { defaultBackend: selected }
  const next = applyMemoryProvidersPatch(current, patch)
  return { next, patch, request: { ...next, patch }, meta: null }
}

/** Builds the next config and minimal patch when updating a single layer override (`null` = inherit). */
export function buildLayerOverrideChange(
  current: MemoryProvidersConfig,
  layer: MemoryLayer,
  nextValue: MemoryBackendId | null,
): PlannedMemoryProviderChange<undefined> {
  const patch: MemoryProvidersPatch = { layerOverrides: { [layer]: nextValue } }
  const next = applyMemoryProvidersPatch(current, patch)
  return { next, patch, request: { ...next, patch }, meta: undefined }
}

/**
 * Builds the next config and minimal patch when switching one degraded layer back to Kettu
 * built-in without disturbing other external layers. Collapses redundant overrides if every layer
 * now resolves to built-in.
 */
export function buildResetLayerProviderChange(
  current: MemoryProvidersConfig,
  layer: MemoryLayer,
  backends: readonly PluginMemoryBackendInfo[] | undefined,
): PlannedMemoryProviderChange<undefined> {
  const overrides = cleanMemoryLayerOverrides(current.layerOverrides)
  if (current.defaultBackend === BUILTIN_MEMORY_BACKEND_ID) {
    delete overrides[layer]
  } else {
    overrides[layer] = BUILTIN_MEMORY_BACKEND_ID
  }
  const defaultInfo = findBackend(backends, current.defaultBackend)
  const allBuiltin = MEMORY_LAYERS.every((candidate) => {
    const chosen = overrides[candidate] ?? current.defaultBackend
    if (chosen === BUILTIN_MEMORY_BACKEND_ID) return true
    if (
      overrides[candidate] === undefined &&
      defaultInfo &&
      !defaultInfo.layers.includes(candidate)
    ) {
      return true
    }
    return false
  })
  if (allBuiltin) {
    if (current.defaultBackend === BUILTIN_MEMORY_BACKEND_ID) {
      const patch: MemoryProvidersPatch = { layerOverrides: { [layer]: null } }
      const next = applyMemoryProvidersPatch(current, patch)
      return { next, patch, request: { ...next, patch }, meta: undefined }
    }
    const cleared: MemoryLayerOverrides = {}
    for (const candidate of MEMORY_LAYERS) {
      if (current.layerOverrides?.[candidate] !== undefined || candidate === layer) {
        cleared[candidate] = null
      }
    }
    const patch: MemoryProvidersPatch =
      Object.keys(cleared).length > 0
        ? { defaultBackend: BUILTIN_MEMORY_BACKEND_ID, layerOverrides: cleared }
        : { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
    const next = applyMemoryProvidersPatch(current, patch)
    return { next, patch, request: { ...next, patch }, meta: undefined }
  }
  const patch: MemoryProvidersPatch = {
    layerOverrides: {
      [layer]:
        current.defaultBackend === BUILTIN_MEMORY_BACKEND_ID ? null : BUILTIN_MEMORY_BACKEND_ID,
    },
  }
  const next = applyMemoryProvidersPatch(current, patch)
  return { next, patch, request: { ...next, patch }, meta: undefined }
}

/** Control target identifier used to coordinate per-control busy states across Memory views. */
export type MemoryProviderMutationTarget =
  'default' | 'layer:global' | 'layer:project' | 'layer:bot'

/** Outcome resolved by `MemoryProvidersQueue.enqueue`. */
export interface MemoryProviderMutationOutcome<TMeta = undefined> {
  providers: MemoryProvidersConfig
  planned: PlannedMemoryProviderChange<TMeta>
}

/** Freshness token captured right before issuing `memory.overview`. */
export interface MemoryProvidersOverviewToken {
  generation: number
  wasBusy: boolean
}

/** Read-only snapshot published by `MemoryProvidersQueue` for UI state subscriptions. */
export interface MemoryProvidersQueueSnapshot {
  /** Authoritative config confirmed by the latest completed mutation until overview catches up. */
  confirmed: MemoryProvidersConfig | null
  /** Latest config received from `memory.overview`. */
  external: MemoryProvidersConfig | null
  /** Effective config to display (folds in-flight and queued mutations on top of base). */
  effective: MemoryProvidersConfig | null
  /** True when at least one provider mutation is in flight or queued. */
  busy: boolean
  /** Control targets currently in flight or queued. */
  busyTargets: ReadonlySet<MemoryProviderMutationTarget>
  /** Monotonic counter bumped whenever a mutation starts or settles. */
  generation: number
}

export interface EnqueueMemoryProviderChangeOptions<TMeta = undefined> {
  targets: readonly MemoryProviderMutationTarget[]
  fallbackBase?: MemoryProvidersConfig
  plan: (base: MemoryProvidersConfig) => PlannedMemoryProviderChange<TMeta>
  submit: (request: MemoryProvidersUpdate) => Promise<MemoryProvidersConfig>
}

interface QueueEntry {
  targets: readonly MemoryProviderMutationTarget[]
  fallbackBase?: MemoryProvidersConfig
  plan: (base: MemoryProvidersConfig) => PlannedMemoryProviderChange<unknown>
  submit: (request: MemoryProvidersUpdate) => Promise<MemoryProvidersConfig>
  resolve: (value: MemoryProviderMutationOutcome<unknown>) => void
  reject: (reason: unknown) => void
}

const EMPTY_TARGETS: ReadonlySet<MemoryProviderMutationTarget> = new Set()

const INITIAL_SNAPSHOT: MemoryProvidersQueueSnapshot = {
  confirmed: null,
  external: null,
  effective: null,
  busy: false,
  busyTargets: EMPTY_TARGETS,
  generation: 0,
}

/**
 * Per-host serialized coordinator for `memory.setProviders` mutations.
 * - Executes provider updates strictly one at a time, planning each queued update against the
 *   latest config confirmed by the host so rapid edits never send stale full snapshots.
 * - Exposes an optimistic `effective` view folded over the confirmed base + pending queue; if one
 *   mutation fails, only that entry is dropped and subsequent queued mutations still run cleanly
 *   against the untouched base.
 * - Guards against stale `memory.overview` responses overwriting freshly confirmed mutations.
 */
export class MemoryProvidersQueue {
  private external: MemoryProvidersConfig | null = null
  private confirmed: MemoryProvidersConfig | null = null
  private readonly queue: QueueEntry[] = []
  private draining = false
  private generation = 0
  private readonly listeners = new Set<() => void>()
  private snapshot: MemoryProvidersQueueSnapshot = INITIAL_SNAPSHOT

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): MemoryProvidersQueueSnapshot => this.snapshot

  /** Captures queue state right before starting a `memory.overview` request. */
  beginOverviewRead(): MemoryProvidersOverviewToken {
    return { generation: this.generation, wasBusy: this.queue.length > 0 }
  }

  /**
   * Reconciles a completed `memory.overview` read with the queue's confirmed state.
   * Returns:
   * - `'applied'` when the overview is fresh or matches the confirmed config.
   * - `'deferred'` while mutations are still in flight (external is recorded for fallback).
   * - `'stale'` when idle, a mutation was confirmed after the overview started, and the overview
   *   disagrees with the confirmed config (caller may issue one fresh overview read to reconcile).
   */
  completeOverviewRead(
    providers: MemoryProvidersConfig,
    token: MemoryProvidersOverviewToken,
  ): 'applied' | 'deferred' | 'stale' {
    const normalized = cloneMemoryProvidersConfig(providers)
    if (this.queue.length > 0) {
      const changed = this.external === null || !memoryProvidersEqual(this.external, normalized)
      this.external = normalized
      if (changed && this.confirmed === null) this.refreshSnapshot()
      return 'deferred'
    }
    if (!token.wasBusy && token.generation === this.generation) {
      const changed =
        this.confirmed !== null ||
        this.external === null ||
        !memoryProvidersEqual(this.external, normalized)
      this.external = normalized
      this.confirmed = null
      if (changed) this.refreshSnapshot()
      return 'applied'
    }
    if (this.confirmed === null) {
      const changed = this.external === null || !memoryProvidersEqual(this.external, normalized)
      this.external = normalized
      if (changed) this.refreshSnapshot()
      return 'applied'
    }
    if (memoryProvidersEqual(this.confirmed, normalized)) {
      this.external = normalized
      this.confirmed = null
      this.refreshSnapshot()
      return 'applied'
    }
    return 'stale'
  }

  /** Enqueues a provider change to run serially against the latest confirmed config. */
  enqueue<TMeta = undefined>(
    options: EnqueueMemoryProviderChangeOptions<TMeta>,
  ): Promise<MemoryProviderMutationOutcome<TMeta>> {
    return new Promise<MemoryProviderMutationOutcome<TMeta>>((resolve, reject) => {
      this.queue.push({
        targets: [...options.targets],
        fallbackBase: options.fallbackBase
          ? cloneMemoryProvidersConfig(options.fallbackBase)
          : undefined,
        plan: options.plan,
        submit: options.submit,
        resolve: resolve as (value: MemoryProviderMutationOutcome<unknown>) => void,
        reject,
      })
      this.generation++
      this.refreshSnapshot()
      if (!this.draining) {
        void this.drain()
      }
    })
  }

  private baseConfig(fallback?: MemoryProvidersConfig): MemoryProvidersConfig {
    if (this.confirmed !== null) return cloneMemoryProvidersConfig(this.confirmed)
    if (this.external !== null) return cloneMemoryProvidersConfig(this.external)
    if (fallback !== undefined) return cloneMemoryProvidersConfig(fallback)
    return { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
  }

  private computeEffective(): MemoryProvidersConfig | null {
    if (this.confirmed === null && this.external === null && this.queue.length === 0) {
      return null
    }
    let acc = this.baseConfig(this.queue[0]?.fallbackBase)
    for (const item of this.queue) {
      try {
        acc = cloneMemoryProvidersConfig(item.plan(acc).next)
      } catch {
        // Keep folding remaining entries; the throwing item will reject cleanly when drained.
      }
    }
    return acc
  }

  private refreshSnapshot(): void {
    const busyTargets = new Set<MemoryProviderMutationTarget>()
    for (const item of this.queue) {
      for (const target of item.targets) {
        busyTargets.add(target)
      }
    }
    this.snapshot = {
      confirmed: this.confirmed ? cloneMemoryProvidersConfig(this.confirmed) : null,
      external: this.external ? cloneMemoryProvidersConfig(this.external) : null,
      effective: this.computeEffective(),
      busy: this.queue.length > 0,
      busyTargets,
      generation: this.generation,
    }
    for (const listener of this.listeners) {
      listener()
    }
  }

  private async drain(): Promise<void> {
    this.draining = true
    try {
      while (this.queue.length > 0) {
        const item = this.queue[0]!
        try {
          const base = this.baseConfig(item.fallbackBase)
          const planned = item.plan(base)
          const updated = cloneMemoryProvidersConfig(await item.submit(planned.request))
          this.confirmed = updated
          this.queue.shift()
          this.generation++
          this.refreshSnapshot()
          item.resolve({ providers: cloneMemoryProvidersConfig(updated), planned })
        } catch (error) {
          this.queue.shift()
          this.generation++
          this.refreshSnapshot()
          item.reject(error)
        }
      }
    } finally {
      this.draining = false
    }
  }
}
