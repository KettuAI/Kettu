// The MCP servers a session's agent has of its own: those in its configuration and its project's,
// and what it does with them beside Kettu's.

import path from 'node:path'
import { harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import { ownMcpOf, type OwnMcp } from '@shared/own-mcp'
import type { Platform } from '@shared/platform'
import type { McpConfigFile } from '../marketplace/mcp-config'
import {
  codexProjectMcpPaths,
  harnessProjectMcpPaths,
  mcpConfigPaths,
} from '../marketplace/mcp-config-paths'
import { readConfiguredMcpNames, readOwnMcpServers } from '../marketplace/mcp-discovery'
import type { OwnServer } from '../marketplace/servers'
import { projectRoots } from '../project-settings'
import { usesMcpExtension } from '../pi/mcp-extension'

export interface SessionOwnMcp {
  own: OwnServer[]
  projectOwn: OwnServer[]
  reservedNames: string[]
  ownMcp: OwnMcp | null
}

export async function sessionOwnMcp(options: {
  platform: Platform
  home: string
  /** The session's agent, with the configuration folder it runs with. */
  agents: readonly { id: AgentId; harness: HarnessId; folder: string | null }[]
  agentId: AgentId
  folder: string | null
  projects: readonly string[]
  getEnv(key: string, agent?: AgentId): string | undefined
}): Promise<SessionOwnMcp> {
  const { platform, home, agents, agentId, folder, projects, getEnv } = options
  const harness = harnessOf(agentId)
  const ownFiles = mcpConfigPaths(platform, home, agents, projects, getEnv, true)
  const projectFiles = folder
    ? harness === 'codex'
      ? codexProjectMcpPaths(await projectRoots(folder, platform), platform)
      : harnessProjectMcpPaths(harness, folder, platform)
    : []
  const systemFiles: McpConfigFile[] =
    harness === 'codex' && platform !== 'win32'
      ? [{ path: '/etc/codex/config.toml', layout: 'codex' }]
      : []
  let ownMcp = ownMcpOf(harness)
  if (harness === 'pi' && ownMcp && ownFiles[0]) {
    // Pi leaves tools out by name, which an extension gives names of its own.
    const byExtension = await usesMcpExtension(path.dirname(ownFiles[0].path))
    ownMcp = { ...ownMcp, leavesOut: !byExtension }
  }
  const [own, projectOwn, reservedNames] = await Promise.all([
    readOwnMcpServers(ownFiles),
    readOwnMcpServers(projectFiles),
    ownMcp?.sameName === 'own'
      ? readConfiguredMcpNames([...ownFiles, ...projectFiles, ...systemFiles])
      : [],
  ])
  return { own, projectOwn, reservedNames, ownMcp }
}
