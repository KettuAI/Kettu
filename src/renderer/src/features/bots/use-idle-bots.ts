// Selector and hook for Bots eligible for the 30-day idle reminder (no work and no entries on).

import { useEffect, useMemo, useState } from 'react'
import { botLastWorkAt, isBotIdleEligible, type BotChannelView, type BotView } from '@shared/bots'
import type { Routine } from '@shared/routines'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useHostsStore } from '@renderer/stores/hosts'
import { routinesRead, useRoutinesStore } from '@renderer/stores/routines'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

const IDLE_TICK_MS = 60 * 60_000

/** Pure selector computing Bots eligible for the 30-day idle reminder, oldest idle first. */
export function selectIdleBots(params: {
  bots: Readonly<Record<string, BotView>>
  homes: Readonly<Record<string, string | null>>
  channels: readonly BotChannelView[]
  routinesById: Readonly<Record<string, Routine>>
  isHostRoutinesReady: (hostId: string | null) => boolean
  isHostOnline: (hostId: string | null) => boolean
  now: number
}): BotView[] {
  const { bots, homes, channels, routinesById, isHostRoutinesReady, isHostOnline, now } = params
  const routineBotIds = new Set<string>()
  for (const routine of Object.values(routinesById)) {
    if (routine.botId) routineBotIds.add(routine.botId)
  }
  const defaultChannelBotIds = new Set<string>()
  for (const channel of channels) {
    if (channel.config.enabled && channel.config.defaultBotId) {
      defaultChannelBotIds.add(channel.config.defaultBotId)
    }
  }
  const eligible: BotView[] = []
  for (const bot of Object.values(bots)) {
    const home = homes[bot.id] ?? null
    if (!isHostOnline(home) || !isHostRoutinesReady(home)) continue
    if (
      isBotIdleEligible(bot, {
        now,
        hasRoutine: routineBotIds.has(bot.id),
        isChannelDefault: home === null && defaultChannelBotIds.has(bot.id),
      })
    ) {
      eligible.push(bot)
    }
  }
  return eligible.sort((a, b) => {
    const aRef = botLastWorkAt(a) ?? a.createdAt
    const bRef = botLastWorkAt(b) ?? b.createdAt
    return aRef - bRef || a.name.localeCompare(b.name)
  })
}

/** Reactive list of Bots eligible for the 30-day idle reminder across online hosts. */
export function useIdleBots(): BotView[] {
  const loaded = useBotsStore((s) => s.loaded)
  const bots = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const channels = useBotsStore((s) => s.channels)
  const routinesState = useRoutinesStore()
  const hostsStatus = useHostsStore((s) => s.status)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = setBeatInterval(() => setNow(Date.now()), IDLE_TICK_MS)
    return () => clearBeat(timer)
  }, [])

  return useMemo(() => {
    if (!loaded) return []
    const onlineHosts = new Set<string>(
      (hostsStatus?.hosts ?? []).filter((host) => !isAway(host.connection)).map((host) => host.id),
    )
    return selectIdleBots({
      bots,
      homes,
      channels,
      routinesById: routinesState.byId,
      isHostRoutinesReady: (hostId) => routinesRead(routinesState, hostId).read,
      isHostOnline: (hostId) => hostId === null || onlineHosts.has(hostId),
      now,
    })
  }, [loaded, bots, homes, channels, routinesState, hostsStatus, now])
}
