// Pure Bot home-host resolution and fail-closed access/mutation guards for Bot memory views.

import { hostOfScopedBotId } from './bot-sidebar-dedupe'
import type { MemoryProvidersConfig, PluginMemoryBackendInfo } from './memory'
import {
  buildResetLayerProviderChange,
  type EnqueueMemoryProviderChangeOptions,
  type MemoryProviderMutationOutcome,
} from './memory-providers'
import type { MemoryProvidersUpdate } from './plugin-memory'
import { isHostOnline, type HostConnection } from './remote/hosts'

export type BotMemoryHostKind = 'local' | 'remote_online' | 'remote_offline' | 'offline_backup'

export type BotMemoryBlockReason = 'offline_backup' | 'host_offline'

export interface ResolveBotHomeHostInput {
  botId: string
  homes?: Readonly<Record<string, string | null>> | null
  /** Optional fallback host resolved from renderer host tables (e.g. `botHost(botId)`). */
  learnedHostId?: string | null
}

/**
 * Resolves a Bot's true owning host ID (`null` for this computer, or the remote host ID).
 *
 * Host-scoped keys (`kettu-host:<hostId>:<rawId>`) always resolve to their embedded remote host
 * and never degrade to `null` (local host), even when `botId` is absent from `homes` (such as
 * offline backup Bots synthesized from `remoteBotBackups`) or erroneously mapped to `null`.
 */
export function resolveBotHomeHostId(input: ResolveBotHomeHostInput): string | null {
  const embedded = hostOfScopedBotId(input.botId)
  if (embedded !== null) return embedded
  if (input.homes && Object.hasOwn(input.homes, input.botId)) {
    const mapped = input.homes[input.botId]
    return typeof mapped === 'string' && mapped.length > 0 ? mapped : null
  }
  if (typeof input.learnedHostId === 'string' && input.learnedHostId.length > 0) {
    return input.learnedHostId
  }
  return null
}

export interface ResolveBotMemoryAccessInput extends ResolveBotHomeHostInput {
  /** Whether `botId` currently exists as a live Bot in `useBotsStore.byId`. */
  isLiveBot: boolean
  /**
   * Explicitly marks a synthesized offline backup Bot view. Also inferred automatically whenever
   * a remote Bot is not present in `byId`.
   */
  isOfflineBackup?: boolean
  /**
   * Connection state of the owning remote host from `useHostsStore`, or `null`/`undefined` when
   * that remote host is not known/paired. Ignored for local Bots.
   */
  remoteHostConnection?: HostConnection | null
  /**
   * Optional parent-provided offline indicator (such as `BotWorkbench`'s `offline` state).
   * Forces access read-only when true.
   */
  offlineHint?: boolean
}

export interface BotMemoryAccess {
  /** True owning host ID (`null` for this computer, or remote host ID). */
  homeHostId: string | null
  /** Distinguishes local, online remote, offline remote, and offline backup Bots. */
  kind: BotMemoryHostKind
  /** True when the Bot belongs to a remote host (`homeHostId !== null`). */
  isRemote: boolean
  /** True when rendering a synthesized offline backup rather than a live Bot on its host. */
  isOfflineBackup: boolean
  /** True when live host reads (`memory.overview`, `memory.query`, `memory.get`) may run. */
  canAccessHost: boolean
  /**
   * True when host mutations (`memory.setProviders`, `memory.save`, `memory.remove`,
   * `bots.answerMemoryProposal`) are allowed. Always false for offline backup views and offline
   * or unreachable remote hosts.
   */
  canMutateHost: boolean
  /** Why host access/mutations are blocked, or `null` when allowed. */
  blockReason: BotMemoryBlockReason | null
}

/**
 * Classifies a Bot's owning host and determines fail-closed read/mutation eligibility for its
 * memory panel and document editor.
 */
export function resolveBotMemoryAccess(input: ResolveBotMemoryAccessInput): BotMemoryAccess {
  const homeHostId = resolveBotHomeHostId(input)
  const isRemote = homeHostId !== null
  const isOfflineBackup = Boolean(input.isOfflineBackup) || (isRemote && !input.isLiveBot)

  if (isOfflineBackup) {
    return {
      homeHostId,
      kind: 'offline_backup',
      isRemote,
      isOfflineBackup: true,
      canAccessHost: false,
      canMutateHost: false,
      blockReason: 'offline_backup',
    }
  }

  if (isRemote) {
    const reachable = !input.offlineHint && isHostOnline(input.remoteHostConnection)
    if (!reachable) {
      return {
        homeHostId,
        kind: 'remote_offline',
        isRemote: true,
        isOfflineBackup: false,
        canAccessHost: false,
        canMutateHost: false,
        blockReason: 'host_offline',
      }
    }
    return {
      homeHostId,
      kind: 'remote_online',
      isRemote: true,
      isOfflineBackup: false,
      canAccessHost: true,
      canMutateHost: true,
      blockReason: null,
    }
  }

  if (input.offlineHint || !input.isLiveBot) {
    return {
      homeHostId: null,
      kind: 'local',
      isRemote: false,
      isOfflineBackup: false,
      canAccessHost: false,
      canMutateHost: false,
      blockReason: 'host_offline',
    }
  }

  return {
    homeHostId: null,
    kind: 'local',
    isRemote: false,
    isOfflineBackup: false,
    canAccessHost: true,
    canMutateHost: true,
    blockReason: null,
  }
}

export type BotMemoryGuardedResult<T = undefined> =
  | { executed: true; hostId: string | null; value: T }
  | { executed: false; hostId: string | null; reason: BotMemoryBlockReason }

/**
 * Fail-closed guard for Bot-scoped memory reads (`memory.overview`, `memory.query`, `memory.get`).
 * Never invokes `run` when the Bot is an offline backup or its owning host is offline/unreachable.
 */
export async function guardBotMemoryRead<T>(
  access: BotMemoryAccess,
  run: (hostId: string | null) => Promise<T>,
): Promise<BotMemoryGuardedResult<T>> {
  if (!access.canAccessHost) {
    return {
      executed: false,
      hostId: access.homeHostId,
      reason: access.blockReason ?? 'host_offline',
    }
  }
  const value = await run(access.homeHostId)
  return { executed: true, hostId: access.homeHostId, value }
}

/**
 * Fail-closed guard for Bot-scoped memory mutations (`memory.setProviders`, `memory.save`,
 * `memory.remove`, `bots.answerMemoryProposal`). Never invokes `run` when the Bot is an offline
 * backup or its owning host is offline/unreachable.
 */
export async function guardBotMemoryMutation<T>(
  access: BotMemoryAccess,
  run: (hostId: string | null) => Promise<T>,
): Promise<BotMemoryGuardedResult<T>> {
  if (!access.canMutateHost) {
    return {
      executed: false,
      hostId: access.homeHostId,
      reason: access.blockReason ?? 'host_offline',
    }
  }
  const value = await run(access.homeHostId)
  return { executed: true, hostId: access.homeHostId, value }
}

export interface SwitchBotLayerToBuiltinDeps {
  access: BotMemoryAccess
  providers: MemoryProvidersConfig
  backends: readonly PluginMemoryBackendInfo[]
  enqueueChange: (
    hostId: string | null,
    options: EnqueueMemoryProviderChangeOptions<undefined>,
  ) => Promise<MemoryProviderMutationOutcome<undefined>>
  setProviders: (
    hostId: string | null,
    update: MemoryProvidersUpdate,
  ) => Promise<MemoryProvidersConfig>
  refreshOverview: (hostId: string | null) => Promise<unknown>
}

/**
 * Fail-closed executor for switching the `bot` memory layer back to Kettu built-in on a Bot's
 * resolved owning host. Refuses to dispatch `memory.setProviders` or refresh overview when the
 * Bot is an offline backup view or its owning remote host is offline/unreachable.
 */
export async function switchBotLayerToBuiltinOnHost(
  deps: SwitchBotLayerToBuiltinDeps,
): Promise<BotMemoryGuardedResult<void>> {
  return guardBotMemoryMutation(deps.access, async (hostId) => {
    await deps.enqueueChange(hostId, {
      targets: ['layer:bot'],
      fallbackBase: deps.providers,
      plan: (base) => buildResetLayerProviderChange(base, 'bot', deps.backends),
      submit: (update) => deps.setProviders(hostId, update),
    })
    await deps.refreshOverview(hostId)
  })
}
