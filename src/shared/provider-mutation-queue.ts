// Serialized per-scope mutation queue with optimistic projection and revision guards for
// agent-provider bindings and provider model lists.

import type {
  AgentProviderBinding,
  AgentProviderBindingUpdateInput,
  AgentProviderSelectionInput,
  AgentProvidersConfig,
} from './agent-providers'
import { buildAgentProviderSelections } from './provider-agent-bind'
import {
  withProviderModels,
  type ModelProvider,
  type ProviderModel,
  type ProviderUpdatePatch,
} from './providers'

export interface ItemReadToken {
  readonly consumer: string
  readonly readToken: number
  readonly mutationEpoch: number
}

export interface HostBulkReadToken {
  readonly consumer: string
  readonly hostReadToken: number
  readonly hostListEpoch: number
  readonly itemEpochs: ReadonlyMap<string, number>
  readonly itemReadTokens: ReadonlyMap<string, number>
}

export interface QueuedMutation<T> {
  /** Optional item identifier (such as providerId) for per-row pending tracking. */
  readonly itemKey?: string
  /** Optional fallback baseline used if the external store does not have an entry yet. */
  readonly initialBaseline?: T
  /** Pure transform projected on top of the latest confirmed snapshot while pending. */
  readonly applyOptimistic?: (base: T) => T
  /** Executes once prior mutations for the same item settle, using the latest confirmed state. */
  readonly execute: (base: T | undefined) => Promise<T>
}

export interface HostMutationQueueOptions<T> {
  readonly getBaseline: (hostKey: string, itemId: string) => T | undefined
  readonly onStateChange: (hostKey: string, itemId: string, next: T) => void
  readonly onPendingChange?: (
    hostKey: string,
    itemId: string,
    pendingCounts: Readonly<Record<string, number>>,
  ) => void
}

interface PendingEntry<T> {
  readonly itemKey?: string
  readonly applyOptimistic?: (base: T) => T
  readonly execute: (base: T | undefined) => Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (error: unknown) => void
}

interface ItemState<T> {
  confirmed: T | undefined
  mutationEpoch: number
  removedEpoch: number
  draining: boolean
  readonly pending: PendingEntry<T>[]
}

interface ConsumerItemReadState {
  nextReadToken: number
  appliedReadToken: number
}

interface ConsumerReadState {
  nextHostReadToken: number
  appliedHostReadToken: number
  readonly items: Map<string, ConsumerItemReadState>
}

interface HostState<T> {
  hostListEpoch: number
  readonly items: Map<string, ItemState<T>>
  readonly consumers: Map<string, ConsumerReadState>
}

function buildPendingCounts<T>(pending: readonly PendingEntry<T>[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const entry of pending) {
    if (!entry.itemKey) continue
    counts[entry.itemKey] = (counts[entry.itemKey] ?? 0) + 1
  }
  return counts
}

/**
 * Coordinates serialized per-item mutations, optimistic projection, partial-failure rollback,
 * and out-of-order read rejection for both single-item and host-wide snapshots.
 */
export class HostMutationQueue<T> {
  private readonly hosts = new Map<string, HostState<T>>()

  constructor(private readonly options: HostMutationQueueOptions<T>) {}

  private getOrCreateHost(hostKey: string): HostState<T> {
    let host = this.hosts.get(hostKey)
    if (!host) {
      host = {
        hostListEpoch: 0,
        items: new Map(),
        consumers: new Map(),
      }
      this.hosts.set(hostKey, host)
    }
    return host
  }

  private getOrCreateItem(host: HostState<T>, itemId: string): ItemState<T> {
    let item = host.items.get(itemId)
    if (!item) {
      item = {
        confirmed: undefined,
        mutationEpoch: 0,
        removedEpoch: 0,
        draining: false,
        pending: [],
      }
      host.items.set(itemId, item)
    }
    return item
  }

  private getOrCreateConsumer(host: HostState<T>, consumer: string): ConsumerReadState {
    let state = host.consumers.get(consumer)
    if (!state) {
      state = {
        nextHostReadToken: 0,
        appliedHostReadToken: 0,
        items: new Map(),
      }
      host.consumers.set(consumer, state)
    }
    return state
  }

  private getOrCreateConsumerItem(
    consumerState: ConsumerReadState,
    itemId: string,
  ): ConsumerItemReadState {
    let state = consumerState.items.get(itemId)
    if (!state) {
      state = {
        nextReadToken: 0,
        appliedReadToken: 0,
      }
      consumerState.items.set(itemId, state)
    }
    return state
  }

  private project(item: ItemState<T>): T | undefined {
    if (item.confirmed === undefined) return undefined
    let state: T = item.confirmed
    for (const entry of item.pending) {
      if (entry.applyOptimistic) {
        state = entry.applyOptimistic(state)
      }
    }
    return state
  }

  private emitPending(hostKey: string, itemId: string, item: ItemState<T>): void {
    this.options.onPendingChange?.(hostKey, itemId, buildPendingCounts(item.pending))
  }

  private safeProjectAndNotify(hostKey: string, itemId: string, item: ItemState<T>): void {
    try {
      const projected = this.project(item)
      if (projected !== undefined) {
        this.options.onStateChange(hostKey, itemId, projected)
      }
    } catch {
      // Projection and state listeners must not abort queue settlement or drop pending entries.
    }
  }

  private safeEmitPending(hostKey: string, itemId: string, item: ItemState<T>): void {
    try {
      this.emitPending(hostKey, itemId, item)
    } catch {
      // Pending-count listeners must not abort queue settlement or drop pending entries.
    }
  }

  enqueue(hostKey: string, itemId: string, task: QueuedMutation<T>): Promise<T> {
    const host = this.getOrCreateHost(hostKey)
    const item = this.getOrCreateItem(host, itemId)

    if (item.pending.length === 0) {
      item.confirmed = this.options.getBaseline(hostKey, itemId) ?? task.initialBaseline
    } else if (item.confirmed === undefined && task.initialBaseline !== undefined) {
      item.confirmed = task.initialBaseline
    }

    return new Promise<T>((resolve, reject) => {
      item.pending.push({
        itemKey: task.itemKey,
        applyOptimistic: task.applyOptimistic,
        execute: task.execute,
        resolve,
        reject,
      })
      item.mutationEpoch++

      this.safeProjectAndNotify(hostKey, itemId, item)
      this.safeEmitPending(hostKey, itemId, item)

      if (!item.draining) {
        void this.drain(hostKey, itemId, item)
      }
    })
  }

  private async drain(hostKey: string, itemId: string, item: ItemState<T>): Promise<void> {
    item.draining = true
    try {
      while (item.pending.length > 0) {
        const head = item.pending[0]!
        const base = item.confirmed
        const startRemovedEpoch = item.removedEpoch
        let succeeded = false
        let confirmedNext!: T
        let executeError: unknown
        try {
          confirmedNext = await head.execute(base)
          succeeded = true
        } catch (error) {
          executeError = error
        }
        item.pending.shift()
        item.mutationEpoch++
        if (succeeded) {
          if (item.removedEpoch === startRemovedEpoch) {
            item.confirmed = confirmedNext
            this.safeProjectAndNotify(hostKey, itemId, item)
          }
          this.safeEmitPending(hostKey, itemId, item)
          head.resolve(confirmedNext)
        } else {
          if (item.removedEpoch === startRemovedEpoch) {
            this.safeProjectAndNotify(hostKey, itemId, item)
          }
          this.safeEmitPending(hostKey, itemId, item)
          head.reject(executeError)
        }
      }
    } finally {
      item.draining = false
      if (item.pending.length > 0) {
        void this.drain(hostKey, itemId, item)
      }
    }
  }

  /** Records an external confirmed snapshot without discarding still-pending queued mutations. */
  recordConfirmed(hostKey: string, itemId: string, value: T): void {
    const host = this.getOrCreateHost(hostKey)
    const item = this.getOrCreateItem(host, itemId)
    item.confirmed = value
    item.mutationEpoch++
    const projected = this.project(item)
    if (projected !== undefined) {
      this.options.onStateChange(hostKey, itemId, projected)
    }
  }

  /** Invalidates in-flight host-wide list reads after a create/remove mutation. */
  recordHostListMutation(hostKey: string): void {
    const host = this.getOrCreateHost(hostKey)
    host.hostListEpoch++
  }

  /** Invalidates both host-wide list reads and any in-flight mutation for a removed item. */
  recordHostItemRemoved(hostKey: string, itemId: string): void {
    const host = this.getOrCreateHost(hostKey)
    host.hostListEpoch++
    const item = this.getOrCreateItem(host, itemId)
    item.confirmed = undefined
    item.mutationEpoch++
    item.removedEpoch++
  }

  beginRead(hostKey: string, itemId: string, consumer = 'default'): ItemReadToken {
    const host = this.getOrCreateHost(hostKey)
    const item = this.getOrCreateItem(host, itemId)
    const consumerState = this.getOrCreateConsumer(host, consumer)
    const consumerItem = this.getOrCreateConsumerItem(consumerState, itemId)
    return {
      consumer,
      readToken: ++consumerItem.nextReadToken,
      mutationEpoch: item.mutationEpoch,
    }
  }

  canApplyRead(hostKey: string, itemId: string, token: ItemReadToken): boolean {
    const host = this.hosts.get(hostKey)
    if (!host) return false
    const item = host.items.get(itemId)
    if (!item) return false
    const consumerItem = host.consumers.get(token.consumer)?.items.get(itemId)
    if (!consumerItem) return false
    if (item.pending.length > 0) return false
    if (token.mutationEpoch !== item.mutationEpoch) return false
    if (token.readToken <= consumerItem.appliedReadToken) return false
    return true
  }

  applyRead(hostKey: string, itemId: string, token: ItemReadToken, value: T): boolean {
    if (!this.canApplyRead(hostKey, itemId, token)) return false
    const host = this.hosts.get(hostKey)!
    const item = host.items.get(itemId)!
    const consumerItem = host.consumers.get(token.consumer)!.items.get(itemId)!
    consumerItem.appliedReadToken = token.readToken
    item.confirmed = value
    this.options.onStateChange(hostKey, itemId, value)
    return true
  }

  beginHostRead(hostKey: string, consumer = 'default'): HostBulkReadToken {
    const host = this.getOrCreateHost(hostKey)
    const consumerState = this.getOrCreateConsumer(host, consumer)
    const itemEpochs = new Map<string, number>()
    for (const [id, item] of host.items) {
      itemEpochs.set(id, item.mutationEpoch)
    }
    const itemReadTokens = new Map<string, number>()
    for (const [id, read] of consumerState.items) {
      itemReadTokens.set(id, read.appliedReadToken)
    }
    return {
      consumer,
      hostReadToken: ++consumerState.nextHostReadToken,
      hostListEpoch: host.hostListEpoch,
      itemEpochs,
      itemReadTokens,
    }
  }

  private isItemProtectedFromHostRead(
    host: HostState<T>,
    consumerState: ConsumerReadState,
    token: HostBulkReadToken,
    itemId: string,
  ): boolean {
    const item = host.items.get(itemId)
    if (item) {
      if (item.pending.length > 0) return true
      if (item.mutationEpoch !== (token.itemEpochs.get(itemId) ?? 0)) return true
    }
    const consumerItem = consumerState.items.get(itemId)
    if (consumerItem && consumerItem.appliedReadToken > (token.itemReadTokens.get(itemId) ?? 0)) {
      return true
    }
    return false
  }

  /**
   * Merges a host-wide array snapshot into `existing`, discarding the snapshot if a newer bulk
   * read or create/remove already ran, and preserving any item whose local mutations or newer
   * single-item reads happened after `token` was issued.
   */
  mergeHostReadList(
    hostKey: string,
    token: HostBulkReadToken,
    existing: readonly T[],
    incoming: readonly T[],
    getId: (item: T) => string,
  ): T[] | null {
    const host = this.hosts.get(hostKey)
    const consumerState = host?.consumers.get(token.consumer)
    if (!host || !consumerState) return null
    if (token.hostReadToken <= consumerState.appliedHostReadToken) return null
    if (token.hostListEpoch !== host.hostListEpoch) return null

    consumerState.appliedHostReadToken = token.hostReadToken
    const existingById = new Map(existing.map((entry) => [getId(entry), entry]))
    const merged: T[] = []

    for (const nextEntry of incoming) {
      const id = getId(nextEntry)
      if (this.isItemProtectedFromHostRead(host, consumerState, token, id)) {
        const item = host.items.get(id)
        const preserved = existingById.get(id) ?? (item ? this.project(item) : undefined)
        if (preserved !== undefined) {
          merged.push(preserved)
          continue
        }
      }
      merged.push(nextEntry)
      const item = host.items.get(id)
      if (item) {
        item.confirmed = nextEntry
      }
      const consumerItem = this.getOrCreateConsumerItem(consumerState, id)
      consumerItem.appliedReadToken = ++consumerItem.nextReadToken
    }

    return merged
  }

  /**
   * Merges a host-wide map snapshot into `existing`, preserving any key whose local mutations or
   * newer single-item reads occurred after `token` was issued.
   */
  mergeHostReadMap<K extends string>(
    hostKey: string,
    token: HostBulkReadToken,
    existing: Partial<Record<K, T>>,
    incoming: Partial<Record<K, T>>,
  ): Partial<Record<K, T>> | null {
    const host = this.hosts.get(hostKey)
    const consumerState = host?.consumers.get(token.consumer)
    if (!host || !consumerState) return null
    if (token.hostReadToken <= consumerState.appliedHostReadToken) return null
    if (token.hostListEpoch !== host.hostListEpoch) return null

    consumerState.appliedHostReadToken = token.hostReadToken
    const merged: Partial<Record<K, T>> = {}
    const keys = new Set<K>([...(Object.keys(existing) as K[]), ...(Object.keys(incoming) as K[])])

    for (const id of keys) {
      if (this.isItemProtectedFromHostRead(host, consumerState, token, id)) {
        const item = host.items.get(id)
        const preserved = existing[id] ?? (item ? this.project(item) : undefined)
        // A change sent before the host's first answer has nothing to keep, so the answer stands.
        if (preserved !== undefined) {
          merged[id] = preserved
          continue
        }
      }
      if (incoming[id] !== undefined) {
        const nextEntry = incoming[id]!
        merged[id] = nextEntry
        const item = host.items.get(id)
        if (item) {
          item.confirmed = nextEntry
        }
        const consumerItem = this.getOrCreateConsumerItem(consumerState, id)
        consumerItem.appliedReadToken = ++consumerItem.nextReadToken
      }
    }

    return merged
  }

  hasPending(hostKey: string, itemId: string): boolean {
    return (this.hosts.get(hostKey)?.items.get(itemId)?.pending.length ?? 0) > 0
  }

  pendingCounts(hostKey: string, itemId: string): Readonly<Record<string, number>> {
    const item = this.hosts.get(hostKey)?.items.get(itemId)
    return item ? buildPendingCounts(item.pending) : {}
  }

  reset(hostKey?: string): void {
    if (hostKey === undefined) {
      this.hosts.clear()
    } else {
      this.hosts.delete(hostKey)
    }
  }
}

export type AgentProviderToggleRpcPlan =
  | { readonly kind: 'updateBinding'; readonly binding: AgentProviderBindingUpdateInput }
  | { readonly kind: 'setSelected'; readonly selections: AgentProviderSelectionInput[] }
  | { readonly kind: 'disconnect'; readonly providerId: string }

/** Computes the wire RPC for toggling a provider binding using the latest confirmed config. */
export function planAgentProviderToggleRpc(
  config: AgentProvidersConfig,
  providerId: string,
  enabled: boolean,
): AgentProviderToggleRpcPlan {
  if (!enabled) {
    return { kind: 'disconnect', providerId }
  }
  if (config.bindings.some((binding) => binding.providerId === providerId)) {
    return {
      kind: 'updateBinding',
      binding: { providerId, convert: true },
    }
  }
  return {
    kind: 'setSelected',
    selections: buildAgentProviderSelections(config.bindings, providerId),
  }
}

/** Merges additional provider selections onto the latest confirmed bindings without dropping others. */
export function mergeAgentProviderSelections(
  latestBindings: readonly AgentProviderBinding[],
  requestedSelections: readonly AgentProviderSelectionInput[],
): AgentProviderSelectionInput[] {
  const byId = new Map<string, AgentProviderSelectionInput>()
  const order: string[] = []
  for (const b of latestBindings) {
    if (byId.has(b.providerId)) continue
    order.push(b.providerId)
    byId.set(b.providerId, {
      providerId: b.providerId,
      ...(b.mainModel ? { mainModel: b.mainModel } : {}),
      fastModel: b.fastModel ?? null,
      subagentModel: b.subagentModel ?? null,
      contextWindow: b.contextWindow ?? null,
      ...(b.convert !== undefined ? { convert: b.convert } : {}),
    })
  }
  for (const sel of requestedSelections) {
    if (!byId.has(sel.providerId)) {
      order.push(sel.providerId)
      byId.set(sel.providerId, { ...sel })
    } else {
      const prev = byId.get(sel.providerId)!
      byId.set(sel.providerId, {
        ...prev,
        ...sel,
      })
    }
  }
  return order.map((id) => byId.get(id)!)
}

/** Optimistically projects toggling a single agent provider binding onto a confirmed config. */
export function applyAgentProviderToggle(
  config: AgentProvidersConfig,
  providerId: string,
  enabled: boolean,
): AgentProvidersConfig {
  if (enabled) {
    const exists = config.bindings.some((binding) => binding.providerId === providerId)
    const bindings: AgentProviderBinding[] = exists
      ? config.bindings.map((binding) =>
          binding.providerId === providerId ? { ...binding, convert: true } : binding,
        )
      : [...config.bindings, { providerId }]
    return {
      ...config,
      bindings,
    }
  }

  const bindings = config.bindings.filter((binding) => binding.providerId !== providerId)
  const dropDefault =
    config.defaultSelection?.kind === 'provider' &&
    config.defaultSelection.providerId === providerId
  if (dropDefault) {
    const next: AgentProvidersConfig = { bindings }
    if (config.officialDisabled === true) next.officialDisabled = true
    return next
  }
  return {
    ...config,
    bindings,
  }
}

/** Optimistically projects updating a single provider binding's fields onto a confirmed config. */
export function applyAgentProviderBindingPatch(
  config: AgentProvidersConfig,
  providerId: string,
  patch: Omit<AgentProviderBindingUpdateInput, 'providerId'>,
): AgentProvidersConfig {
  const existing = config.bindings.find((binding) => binding.providerId === providerId)
  if (!existing) return config
  const nextBinding: AgentProviderBinding = {
    ...existing,
    ...(patch.mainModel !== undefined ? { mainModel: patch.mainModel } : {}),
    ...(patch.fastModel !== undefined ? { fastModel: patch.fastModel } : {}),
    ...(patch.subagentModel !== undefined ? { subagentModel: patch.subagentModel } : {}),
    ...(patch.contextWindow !== undefined ? { contextWindow: patch.contextWindow } : {}),
    ...(patch.convert !== undefined ? { convert: patch.convert } : {}),
    ...(patch.terminal !== undefined
      ? {
          terminal: {
            enabled: patch.terminal.enabled,
            ...(existing.terminal?.backedUp !== undefined
              ? { backedUp: existing.terminal.backedUp }
              : {}),
          },
        }
      : {}),
  }

  const bindings = config.bindings.map((binding) => {
    if (binding.providerId === providerId) return nextBinding
    if (patch.terminal?.enabled && binding.terminal?.enabled) {
      return {
        ...binding,
        terminal: { ...binding.terminal, enabled: false },
      }
    }
    return binding
  })

  return { ...config, bindings }
}

/** Optimistically projects toggling an agent's official/native source flag. */
export function applyAgentOfficialDisabled(
  config: AgentProvidersConfig,
  disabled: boolean,
): AgentProvidersConfig {
  if (disabled) {
    return { ...config, officialDisabled: true }
  }
  const next: AgentProvidersConfig = { bindings: config.bindings }
  if (config.defaultSelection) next.defaultSelection = config.defaultSelection
  return next
}

/** Applies a single model enable/disable toggle onto the latest model list. */
export function applyProviderModelToggle(
  models: readonly ProviderModel[],
  modelId: string,
  enabled: boolean,
): ProviderModel[] {
  return models.map((model) =>
    model.id === modelId ? { ...model, enabled, isNew: undefined, userModified: true } : model,
  )
}

/** Applies a batch enable/disable update onto the latest model list. */
export function applyProviderModelsBatchSet(
  models: readonly ProviderModel[],
  modelIds: readonly string[],
  enabled: boolean,
): ProviderModel[] {
  const target = new Set(modelIds)
  return models.map((model) =>
    target.has(model.id) ? { ...model, enabled, isNew: undefined, userModified: true } : model,
  )
}

/** Inverts enabled flags for `modelIds` using the latest model list. */
export function applyProviderModelsBatchInvert(
  models: readonly ProviderModel[],
  modelIds: readonly string[],
): ProviderModel[] {
  const target = new Set(modelIds)
  return models.map((model) =>
    target.has(model.id)
      ? { ...model, enabled: !model.enabled, isNew: undefined, userModified: true }
      : model,
  )
}

/** Adds one model entry, unless the latest model list has its id already. */
export function applyProviderModelAdd(
  models: readonly ProviderModel[],
  added: ProviderModel,
): ProviderModel[] {
  return models.some((model) => model.id === added.id) ? [...models] : [...models, added]
}

/** Upserts one model entry onto the latest model list. */
export function applyProviderModelUpsert(
  models: readonly ProviderModel[],
  nextModel: ProviderModel,
): ProviderModel[] {
  const exists = models.some((model) => model.id === nextModel.id)
  return exists
    ? models.map((model) => (model.id === nextModel.id ? nextModel : model))
    : [...models, nextModel]
}

/** Deletes one model entry from the latest model list. */
export function applyProviderModelDelete(
  models: readonly ProviderModel[],
  modelId: string,
): ProviderModel[] {
  return models.filter((model) => model.id !== modelId)
}

/** Projects simple provider patch fields optimistically while a `providers.update` is in flight. */
export function applyProviderPatchOptimistic(
  provider: ModelProvider,
  patch: ProviderUpdatePatch,
): ModelProvider {
  return {
    ...(patch.models !== undefined ? withProviderModels(provider, patch.models) : provider),
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
    ...(patch.routeId !== undefined ? { routeId: patch.routeId } : {}),
    ...(patch.followPresetUpdates !== undefined
      ? { followPresetUpdates: patch.followPresetUpdates }
      : {}),
    ...(patch.endpoints !== undefined ? { endpoints: { ...patch.endpoints } } : {}),
    ...(patch.authKind !== undefined ? { authKind: patch.authKind } : {}),
    ...(patch.headers !== undefined ? { headers: { ...patch.headers } } : {}),
    ...(patch.currency !== undefined ? { currency: patch.currency } : {}),
    ...(patch.balanceSpec !== undefined ? { balanceSpec: patch.balanceSpec } : {}),
    ...(patch.budget !== undefined ? { budget: patch.budget } : {}),
    ...(patch.disabled !== undefined ? { disabled: patch.disabled } : {}),
    ...(patch.newModels !== undefined ? { newModels: patch.newModels ?? undefined } : {}),
  }
}
