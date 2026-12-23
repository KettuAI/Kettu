import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { botOpenWork, type BotOpenWork } from '@shared/bot-open-work'
import type { BotRequest } from '@shared/bots'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { awayHosts, useHostsStore } from '@renderer/stores/hosts'
import {
  botWorkTrees,
  hostOfSession,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'

const NO_NODES: SessionNode[] = []
const NO_WORK: BotOpenWork[] = []

/** A Bot's work sessions that go on or wait for the user, from its trees and requests. */
export function useOpenWork(
  nodes: readonly SessionNode[],
  requests: readonly BotRequest[],
  away: boolean,
): BotOpenWork[] {
  const awayIds = useHostsStore(useShallow(() => awayHosts()))
  return useMemo(() => {
    if (away || nodes.length === 0) return NO_WORK
    const work = botOpenWork({
      nodes,
      requests,
      reachable: (summary) => {
        const hostId = hostOfSession(summary)
        return hostId === null || !awayIds.includes(hostId)
      },
    })
    return work.length > 0 ? work : NO_WORK
  }, [away, awayIds, nodes, requests])
}

/** The same for a view that holds neither the Bot's trees nor its requests. */
export function useBotOpenWork(botId: string, away: boolean): BotOpenWork[] {
  const nodes = useSessionsStore(useShallow((s) => botWorkTrees(s.byId).get(botId) ?? NO_NODES))
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, botId)))
  return useOpenWork(nodes, requests, away)
}
