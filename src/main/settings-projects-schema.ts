// Which projects a server or a skill of the settings goes to, as a patch or the file gives it.

import { MAX_MCP_PROJECTS, type McpProjects } from '@shared/mcp-insight'
import { isAbsolutePath } from '../agent-host/paths'

const MAX_PATH_LENGTH = 4096

/** The choice of projects by their absolute paths, or why it is not one; a file drops other keys. */
export function parseProjects(raw: unknown, path: string, strict: boolean): McpProjects | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return `"${path}" must be an object`
  }
  const extra = Object.keys(raw).find((key) => key !== 'mode' && key !== 'paths')
  if (strict && extra !== undefined) return `Unknown setting "${path}.${extra}"`
  const { mode, paths } = raw as Record<string, unknown>
  if (mode !== 'only' && mode !== 'except') {
    return `"${path}.mode" must be one of "only", "except"`
  }
  if (!Array.isArray(paths) || paths.length > MAX_MCP_PROJECTS) {
    return `"${path}.paths" must be a list of at most ${MAX_MCP_PROJECTS} folders`
  }
  for (const item of paths) {
    if (
      typeof item !== 'string' ||
      item.length > MAX_PATH_LENGTH ||
      !isAbsolutePath(item, process.platform)
    ) {
      return `"${path}.paths" must hold absolute folder paths`
    }
  }
  return { mode, paths: [...new Set(paths as string[])] }
}
