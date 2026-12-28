// Which MCP support a Pi installation uses: its own, or an extension's such as pi-mcp-adapter,
// which connects the servers Kettu registers but knows fewer of their settings.

import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { McpServer } from '../connection'
import type { Env } from '../find-command'
import { MCP_RESUME_WAIT_VARIABLE, piLeftOut, piServers, SERVERS_VARIABLE } from './extension'
import { SERVICE_NAME } from '../service-name'
import { piAgentDir } from './session-files'

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/** Whether Pi's settings turn its own MCP support off or load pi-mcp-adapter. */
export function mcpByExtension(settings: string): boolean {
  try {
    const { packages, extensions } = object(JSON.parse(settings))
    const listed = (value: unknown): string[] =>
      (Array.isArray(value) ? value : []).map((item) => String(object(item).source ?? item))
    return (
      listed(extensions).some((item) => item === '-builtin:mcp' || item === '!builtin:mcp') ||
      [...listed(packages), ...listed(extensions)].some((item) =>
        /(?:^|[:/\\@])pi-mcp-adapter(?:$|[@/\\#.])/.test(item),
      )
    )
  } catch {
    return false
  }
}

/** The same for the settings in Pi's agent folder. */
export async function usesMcpExtension(agentDir: string): Promise<boolean> {
  const file = path.join(agentDir, 'settings.json')
  return mcpByExtension(await readFile(file, 'utf8').catch(() => ''))
}

/** Adds the session's servers to what starts pi: its arguments and the extension's variables. */
export async function handMcpServers(
  servers: readonly McpServer[] | undefined,
  env: Env,
  platform: Platform,
  args: string[],
  extra: Record<string, string>,
  waitOnResume = false,
): Promise<void> {
  if (!servers || servers.length === 0) return
  const byExtension = await usesMcpExtension(piAgentDir(env, os.homedir(), platform))
  const list = piServers(servers, byExtension)
  if (list.length > 0) extra[SERVERS_VARIABLE] = JSON.stringify(list)
  if (
    waitOnResume &&
    list.some((server) => server.name !== SERVICE_NAME && server.config.enabled !== false)
  ) {
    extra[MCP_RESUME_WAIT_VARIABLE] = '1'
  }
  args.push(...piLeftOut(servers))
}
