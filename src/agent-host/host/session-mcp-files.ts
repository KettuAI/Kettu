import type { HarnessId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { McpConfigFile } from '../marketplace/mcp-config'
import { codexProjectMcpPaths, harnessProjectMcpPaths } from '../marketplace/mcp-config-paths'
import { projectRoots } from '../project-settings'

/** The files besides its own that a session's agent reads MCP servers from. */
export async function sessionMcpFiles(
  harness: HarnessId,
  folder: string | null,
  platform: Platform,
): Promise<{ projectOwnFiles: McpConfigFile[]; systemFiles: McpConfigFile[] }> {
  const projectOwnFiles = folder
    ? harness === 'codex'
      ? codexProjectMcpPaths(await projectRoots(folder, platform), platform)
      : harnessProjectMcpPaths(harness, folder, platform)
    : []
  const systemFiles: McpConfigFile[] =
    harness === 'codex' && platform !== 'win32'
      ? [{ path: '/etc/codex/config.toml', layout: 'codex' }]
      : []
  return { projectOwnFiles, systemFiles }
}
