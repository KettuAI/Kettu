// What the settings hold by a project's folder. The process that owns settings.json keeps them in
// memory, so it moves them itself; the host does the same to the copy it was started with.

import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { McpConfigSource } from '@shared/mcp-discovery'
import type { Platform } from '@shared/platform'
import type { ProjectFolderMove } from '@shared/project-move'
import { movePath, type PathMove } from './rule'

interface Moved {
  mcp: MarketServer[]
  skills: MarketSkill[]
}

const pathAfter = (value: string, move: PathMove): string => movePath(value, move) ?? value

/** The configuration file a server came from, which may be a project's own. */
function sourceAfter(source: McpConfigSource, move: PathMove): McpConfigSource {
  return {
    ...source,
    path: pathAfter(source.path, move),
    ...(source.project === undefined ? {} : { project: pathAfter(source.project, move) }),
  }
}

/**
 * Which projects a server goes to, where it was imported from, and the folder a skill was copied
 * from. A server's own command and arguments are the user's words and stay.
 */
export function marketplaceAfter<Market extends Moved>(
  market: Market,
  moves: readonly ProjectFolderMove[],
  platform: Platform,
): Market {
  let { mcp, skills } = market
  for (const { from, to } of moves) {
    const move: PathMove = { from, to, platform }
    mcp = mcp.map((server) => ({
      ...server,
      ...(server.projects
        ? {
            projects: {
              ...server.projects,
              paths: [...new Set(server.projects.paths.map((item) => pathAfter(item, move)))],
            },
          }
        : {}),
      ...(server.importedFrom
        ? { importedFrom: server.importedFrom.map((source) => sourceAfter(source, move)) }
        : {}),
      ...(server.importedWith ? { importedWith: sourceAfter(server.importedWith, move) } : {}),
    }))
    skills = skills.map((skill) =>
      skill.source === 'local' ? { ...skill, origin: pathAfter(skill.origin, move) } : skill,
    )
  }
  return { ...market, mcp, skills }
}
