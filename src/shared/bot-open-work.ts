// A Bot's work sessions still going on or waiting for the user, as its sidebar row, its empty chat
// and the Activity view list them.

import type { SessionSummary } from './agent-host'
import { botDeliveryWaits } from './bot-delivery'
import { isLiveWorkRunning, isPendingInBackground } from './bot-sidebar-state'
import {
  findBotWorkRequest,
  isBotRequestAwaitingApproval,
  isBotWorkProjectVisible,
  type Bot,
  type BotRequest,
} from './bots'
import { subagentRunning, userWaitingCount } from './session-groups'

/** A work session with its sub-sessions and sub-agents, as the session tree holds them. */
export interface BotWorkNode {
  summary: SessionSummary
  children: readonly { summary: SessionSummary }[]
  subagents: readonly SessionSummary[]
}

export type BotOpenWorkState = 'waiting' | 'running' | 'background'

export interface BotOpenWork {
  id: string
  summary: SessionSummary
  /** The request it works on, when it is loaded. */
  request: BotRequest | undefined
  state: BotOpenWorkState
}

function openState(node: BotWorkNode, request: BotRequest | undefined): BotOpenWorkState | null {
  const { summary } = node
  const children = node.children.filter((child) => child.summary.archivedAt === null)
  if (
    (request && isBotRequestAwaitingApproval(request)) ||
    (request?.status === 'delivered' &&
      request.archivedAt === null &&
      !request.supersededBy &&
      botDeliveryWaits(request.delivery)) ||
    (summary.directPermissionCount ?? 0) > 0 ||
    summary.folderAsk !== undefined ||
    children.some((child) => userWaitingCount(child.summary) > 0)
  ) {
    return 'waiting'
  }
  const inBackground = isPendingInBackground(summary)
  if (isLiveWorkRunning(summary) && !inBackground) return 'running'
  if (children.some((child) => isLiveWorkRunning(child.summary))) return 'running'
  if (inBackground || node.subagents.some(subagentRunning)) return 'background'
  const accepted =
    request?.archivedAt === null &&
    !request.supersededBy &&
    (request.status === 'received' || request.status === 'running')
  return accepted ? 'running' : null
}

/**
 * The work sessions of one Bot to list, those waiting for the user first and the latest started
 * first among each, so a message never moves a row. `reachable` tells whether a session's computer
 * can be reached now, since one out of reach neither tells its state nor opens.
 */
export function botOpenWork(input: {
  nodes: readonly BotWorkNode[]
  requests: readonly BotRequest[]
  reachable: (summary: SessionSummary) => boolean
}): BotOpenWork[] {
  const open: BotOpenWork[] = []
  for (const node of input.nodes) {
    const { summary } = node
    if (summary.archivedAt !== null || !input.reachable(summary)) continue
    const request = findBotWorkRequest(input.requests, summary.id)
    const state = openState(node, request)
    if (state) open.push({ id: summary.id, summary, request, state })
  }
  return open.sort(
    (a, b) =>
      Number(b.state === 'waiting') - Number(a.state === 'waiting') ||
      b.summary.createdAt - a.summary.createdAt ||
      (a.id < b.id ? -1 : 1),
  )
}

/**
 * Whether Activity lists a Bot's work session of this bucket: all that goes on or waits, and one a
 * restart cut off only where the Bot's work shows among the projects.
 */
export function botWorkInActivity(
  bucket: 'waiting' | 'interrupted' | 'running' | 'background' | 'completed',
  session: Pick<SessionSummary, 'origin' | 'bot'>,
  bot: Pick<Bot, 'showWorkInProjects'> | null | undefined,
): boolean {
  if (bucket === 'waiting' || bucket === 'running' || bucket === 'background') return true
  return isBotWorkProjectVisible(session, bot)
}
