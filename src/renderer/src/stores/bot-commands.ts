import { create } from 'zustand'
import type { AgentId, SlashCommand } from '@shared/thread'
import { hostAt } from '@renderer/lib/host'

export interface BotCommandsEntry {
  commands: SlashCommand[]
  loaded: boolean
  loading: boolean
}

interface BotCommandsStore {
  /** Cached agent commands/skills for blank Bot composers, keyed by host, Bot ID, and agent ID. */
  byKey: Record<string, BotCommandsEntry>
}

const NONE: SlashCommand[] = []
const EMPTY: BotCommandsEntry = { commands: NONE, loaded: false, loading: false }

/** Agent slash commands and skills available to blank Bot chats before their first turn. */
export const useBotCommandsStore = create<BotCommandsStore>()(() => ({ byKey: {} }))

const hostKeyOf = (hostId: string | null): string => hostId ?? ''

/** Stable cache key for a Bot blank-chat composer's agent commands on a host. */
export function botCommandsKey(hostId: string | null, botId: string, agentId: AgentId): string {
  return `${hostKeyOf(hostId)}\0${botId}\0${agentId}`
}

/** Returns the cached command/skill state for `(hostId, botId, agentId)`. */
export function useBotCommands(
  hostId: string | null,
  botId: string,
  agentId: AgentId,
): BotCommandsEntry {
  const key = botCommandsKey(hostId, botId, agentId)
  return useBotCommandsStore((s) => s.byKey[key] ?? EMPTY)
}

const inFlight = new Map<string, Promise<void>>()
const requestSeq = new Map<string, number>()
const hostEpoch = new Map<string, number>()

const epochOf = (hostId: string | null): number => hostEpoch.get(hostKeyOf(hostId)) ?? 0

/**
 * Loads agent slash commands and skills for an uncreated Bot chat on `hostId`.
 * Deduplicates concurrent identical calls, ignores stale out-of-order responses, and degrades
 * cleanly when talking to older hosts that do not implement `bots.listCommands`.
 */
export function loadBotCommands(
  hostId: string | null,
  botId: string,
  agentId: AgentId,
  model?: string | null,
): Promise<void> {
  const key = botCommandsKey(hostId, botId, agentId)
  const flightKey = `${key}\0${model ?? ''}`
  const existing = inFlight.get(flightKey)
  if (existing) return existing

  const epoch = epochOf(hostId)
  const seq = (requestSeq.get(key) ?? 0) + 1
  requestSeq.set(key, seq)

  useBotCommandsStore.setState((s) => {
    const prev = s.byKey[key]
    if (prev?.loading) return s
    return {
      byKey: {
        ...s.byKey,
        [key]: {
          commands: prev?.commands ?? NONE,
          loaded: prev?.loaded ?? false,
          loading: true,
        },
      },
    }
  })

  const params = {
    botId,
    agentId,
    ...(model !== undefined ? { model } : {}),
  }

  const read = hostAt(hostId, 'bots.listCommands', params)
    .then(
      ({ commands }) => (Array.isArray(commands) ? commands : null),
      () => null,
    )
    .then((commands) => {
      if (epochOf(hostId) !== epoch || requestSeq.get(key) !== seq) return
      useBotCommandsStore.setState((s) => {
        const prev = s.byKey[key]
        return {
          byKey: {
            ...s.byKey,
            [key]: {
              commands: commands ?? prev?.commands ?? NONE,
              loaded: true,
              loading: false,
            },
          },
        }
      })
    })
    .finally(() => {
      if (inFlight.get(flightKey) === read) inFlight.delete(flightKey)
    })

  inFlight.set(flightKey, read)
  return read
}

/** Updates cached draft commands from a ready or updated Bot prepared session. */
export function receiveBotPreparedCommands(
  hostId: string | null,
  botId: string,
  agentId: AgentId,
  commands: readonly SlashCommand[],
): void {
  const key = botCommandsKey(hostId, botId, agentId)
  requestSeq.set(key, (requestSeq.get(key) ?? 0) + 1)
  useBotCommandsStore.setState((s) => ({
    byKey: {
      ...s.byKey,
      [key]: {
        commands: [...commands],
        loaded: true,
        loading: false,
      },
    },
  }))
}

/** Clears cached Bot draft commands for a disconnected or reset remote host. */
export function forgetHostBotCommands(hostId: string): void {
  const prefix = `${hostId}\0`
  hostEpoch.set(hostId, (hostEpoch.get(hostId) ?? 0) + 1)
  for (const flightKey of inFlight.keys()) {
    if (flightKey.startsWith(prefix)) inFlight.delete(flightKey)
  }
  for (const key of requestSeq.keys()) {
    if (key.startsWith(prefix)) requestSeq.delete(key)
  }
  useBotCommandsStore.setState((s) => {
    let changed = false
    const byKey: Record<string, BotCommandsEntry> = {}
    for (const [key, entry] of Object.entries(s.byKey)) {
      if (key.startsWith(prefix)) {
        changed = true
      } else {
        byKey[key] = entry
      }
    }
    return changed ? { byKey } : s
  })
}
