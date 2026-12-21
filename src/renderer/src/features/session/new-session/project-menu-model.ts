import type { Project } from '@shared/agent-host'
import {
  BOT_COLLAPSED_LIMIT,
  BOT_ITEM,
  botItemValue,
  buildProjectGroups,
  collectNewSessionBotTargets,
  isBotHostAway,
  isMoreBotsValue,
  matchesProjectMenuItem,
  MORE_BOTS,
  NO_PROJECT,
  OPEN_ON,
  OPEN_PROJECT,
  parseBotItemValue,
  resolveBotHomeHost,
  sortPinnedProjects,
  type NewSessionBotTarget,
  type ProjectGroup,
  type ProjectGroupsOptions,
} from '@shared/new-session-targets'
import { hostOfPath } from '@renderer/lib/host-paths'
import type { OtherHost } from '@renderer/stores/hosts'

export {
  BOT_COLLAPSED_LIMIT,
  BOT_ITEM,
  botItemValue,
  collectNewSessionBotTargets,
  isBotHostAway,
  isMoreBotsValue,
  matchesProjectMenuItem,
  MORE_BOTS,
  NO_PROJECT,
  OPEN_ON,
  OPEN_PROJECT,
  parseBotItemValue,
  resolveBotHomeHost,
  sortPinnedProjects,
  type NewSessionBotTarget,
  type ProjectGroup,
  type ProjectGroupsOptions,
}

/**
 * The groups of the menu: No project, pinned then recent projects (or grouped by host with pinned
 * projects first once there are other hosts), optional Bots after projects and before Open
 * project…, and Open last. With `scope`, one host's projects alone (null being this computer),
 * including No project on that host.
 */
export function projectGroups(
  projects: readonly Project[],
  hosts: readonly OtherHost[],
  scope?: string | null,
  options?: ProjectGroupsOptions,
): ProjectGroup[] {
  return buildProjectGroups(projects, hosts, hostOfPath, scope, options)
}
