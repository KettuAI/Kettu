// Whether a permission request is inside a routine's scope, by the platform's path rules.

import path from 'node:path'
import { harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { PermissionScope } from '@shared/routines'
import type { PermissionKind, ToolKind } from '@shared/thread'
import { isAbsolutePath, pathKey } from '../paths'

const ASKING_MODES: Partial<Record<HarnessId, Record<PermissionScope['level'], string>>> = {
  'claude-code': { read: 'default', edit: 'default', commands: 'default' },
  codex: { read: 'read-only', edit: 'workspace-write', commands: 'workspace-write' },
  antigravity: { read: 'default', edit: 'default', commands: 'default' },
  grok: { read: 'default', edit: 'default', commands: 'default' },
  pi: { read: 'default', edit: 'default', commands: 'default' },
  omp: { read: 'plan', edit: 'default', commands: 'default' },
  deepseek: { read: 'read-only', edit: 'workspace-write', commands: 'workspace-write' },
  opencode: { read: 'plan', edit: 'build', commands: 'build' },
  zcode: { read: 'plan', edit: 'edit', commands: 'build' },
  'fake-agent': { read: 'ask', edit: 'ask', commands: 'ask' },
}

/**
 * Maps an agent and permission scope level to the non-full-access asking mode that enforces
 * that ceiling. Returns null for harnesses without a known mode mapping.
 */
export function askingModeForScope(
  agentId: AgentId,
  level: PermissionScope['level'],
): string | null {
  return ASKING_MODES[harnessOf(agentId)]?.[level] ?? null
}

export interface ScopeRequest {
  toolKind: ToolKind
  /** Every path the request names, as the agent sent it. */
  locations: readonly string[]
  options: readonly { id: string; kind: PermissionKind }[]
}

// Fetch is in every level, gated by the web switch below.
const BASE_KINDS: readonly ToolKind[] = ['read', 'search', 'think', 'fetch']
const EDIT_KINDS: readonly ToolKind[] = [...BASE_KINDS, 'edit', 'delete', 'move']
const COMMAND_KINDS: readonly ToolKind[] = [...EDIT_KINDS, 'execute']

function allowedKinds(level: PermissionScope['level']): readonly ToolKind[] {
  return level === 'read' ? BASE_KINDS : level === 'edit' ? EDIT_KINDS : COMMAND_KINDS
}

export interface ScopeCheckOptions {
  /** 允许对项目目录之外的路径执行只读与搜索操作（如定时任务启用 full-access 时）。 */
  allowOutsideReads?: boolean
  /** 除项目目录外，允许按当前 scope 级别进行读写与命令执行的额外已授权文件夹根路径。 */
  writeRoots?: readonly string[]
}

/**
 * Whether the request is inside the scope: its kind at the level, every location it names in
 * the project (or an explicitly granted `writeRoots` folder) and outside `.git`, and no location
 * only for the kinds that name none. Reads and searches may also name locations under `readRoots`,
 * or anywhere when `allowOutsideReads` is set.
 */
export function withinScope(
  scope: PermissionScope,
  projectPath: string,
  request: Pick<ScopeRequest, 'toolKind' | 'locations'>,
  platform: Platform,
  readRoots: readonly string[] = [],
  options?: ScopeCheckOptions,
): boolean {
  const { toolKind, locations } = request
  if (!allowedKinds(scope.level).includes(toolKind)) return false
  if (toolKind === 'fetch' && !scope.web) return false
  const reading = toolKind === 'read' || toolKind === 'search'
  if (reading && options?.allowOutsideReads) return true
  if (locations.length === 0) {
    return toolKind === 'think' || toolKind === 'fetch' || toolKind === 'execute'
  }
  const sep = separator(platform)
  const project = pathKey(projectPath, platform)
  const git = pathKey(`${projectPath}${sep}.git`, platform)
  const edit = toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move'
  const roots = reading ? readRoots.map((root) => pathKey(root, platform)) : []
  const writeEntries = (options?.writeRoots ?? []).map((root) => ({
    key: pathKey(root, platform),
    git: pathKey(`${root}${sep}.git`, platform),
  }))
  return locations.every((location) => {
    const key = locationKey(projectPath, location, platform)
    if (inside(key, project, platform)) {
      return !edit || !inside(key, git, platform)
    }
    for (const writable of writeEntries) {
      if (inside(key, writable.key, platform)) {
        return !edit || !inside(key, writable.git, platform)
      }
    }
    return roots.some((root) => inside(key, root, platform))
  })
}

/**
 * The `allow_once` option to answer with, or null to let the request wait. An `allow_always`
 * option is never picked: it would outlive the run in the agent's own settings.
 */
export function scopeAnswer(
  scope: PermissionScope,
  projectPath: string,
  request: ScopeRequest,
  platform: Platform,
  readRoots: readonly string[] = [],
  options?: ScopeCheckOptions,
): string | null {
  if (!withinScope(scope, projectPath, request, platform, readRoots, options)) return null
  return request.options.find((option) => option.kind === 'allow_once')?.id ?? null
}

function separator(platform: Platform): string {
  return platform === 'win32' ? '\\' : '/'
}

/** A location as a key; a relative one resolves against the project, the agent's folder. */
function locationKey(projectPath: string, location: string, platform: Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  const absolute = isAbsolutePath(location, platform)
    ? p.normalize(location)
    : p.resolve(projectPath, location)
  return pathKey(absolute, platform)
}

function inside(key: string, root: string, platform: Platform): boolean {
  if (key === root) return true
  const sep = separator(platform)
  return key.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}
