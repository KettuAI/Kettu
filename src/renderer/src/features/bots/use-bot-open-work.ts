import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { botOpenWork, isBotWorkListedInProject, type BotOpenWork } from '@shared/bot-open-work'
import type { BotRequest, BotView } from '@shared/bots'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { awayHosts, shownHosts, useHostsStore, useOtherHosts } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  botWorkTrees,
  hostOfSession,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'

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

/**
 * Filters a Bot's open work to sessions not already listed under an active project in the sidebar,
 * so Bot-private and workspace work stays reachable under the Bot without duplicating project rows.
 */
export function useSidebarOpenWork(
  bot: Pick<BotView, 'showWorkInProjects'> | null | undefined,
  openWork: readonly BotOpenWork[],
): BotOpenWork[] {
  const projects = useProjectsStore((s) => s.projects)
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const visibleHosts = useMemo(
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder, hostWorkspaces) : null),
    [others, hostFilter, hostOrder, hostWorkspaces],
  )
  return useMemo(() => {
    if (openWork.length === 0) return NO_WORK
    const unlisted = openWork.filter(
      (item) =>
        !isBotWorkListedInProject({
          summary: item.summary,
          bot,
          projects,
          hostShown: visibleHosts === null || visibleHosts.includes(hostOfSession(item.summary)),
        }),
    )
    return unlisted.length > 0 ? unlisted : NO_WORK
  }, [bot, openWork, projects, visibleHosts])
}

/** The same for a view that holds neither the Bot's trees nor its requests. */
export function useBotOpenWork(botId: string, away: boolean): BotOpenWork[] {
  const nodes = useSessionsStore(useShallow((s) => botWorkTrees(s.byId).get(botId) ?? NO_NODES))
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, botId)))
  return useOpenWork(nodes, requests, away)
}
