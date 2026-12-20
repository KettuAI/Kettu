// ZCode CLI per-session MCP configuration builder and isolated config directory manager.
// ZCode reads user-level MCP servers, permission allowlists and hooks from
// `~/.zcode/cli/config.json` (resolved from HOME / USERPROFILE) and validates each server entry
// with a strict schema. Kettu materializes an isolated 0o700 home directory per session with a
// 0o600 `config.json` so sessions receive Kettu's HTTP MCP server (with Bearer auth) and
// user-enabled MCP servers without mutating the user's global `~/.zcode/cli/config.json` or
// exposing secrets on CLI arguments.

import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { McpServer } from '../connection'
import { getEnv, type Env } from '../find-command'
import { mergeLoopbackNoProxy } from '../shell-env'
import { versionAtLeast } from '../versions'

/**
 * Earliest ZCode CLI version verified to support strict `mcp.servers` (`http`/`sse`/`stdio`
 * with custom `headers`), `features.mcp`, and `PreToolUse` process hooks.
 */
export const ZCODE_MCP_MIN_VERSION = '0.16.9'

const ZCODE_STORAGE_DIR_VAR = 'ZCODE_STORAGE_DIR'
const ZCODE_SESSION_DB_PATH_VAR = 'ZCODE_SESSION_DB_PATH'
const ZCODE_SESSION_DB_VAR = 'ZCODE_SESSION_DB'
const DISABLED_SERVER_PLACEHOLDER_URL = 'http://127.0.0.1/disabled'
const REMOVE_RETRY_DELAYS_MS = [50, 100, 200, 400] as const
const RETRYABLE_REMOVE_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'])

export interface ZCodeMcpStdioConfig {
  type: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  enabled: boolean
}

export interface ZCodeMcpRemoteConfig {
  type: 'http' | 'sse'
  url: string
  headers?: Record<string, string>
  enabled: boolean
}

export type ZCodeMcpServerConfig = ZCodeMcpStdioConfig | ZCodeMcpRemoteConfig

export interface ZCodePermissionHookSpec {
  command: string
  args?: readonly string[]
  timeoutMs?: number
}

export interface ZCodeSessionConfigInput {
  baseConfig: Record<string, unknown>
  realHome: string
  platform: Platform
  env: Env
  mcpServers: readonly McpServer[]
  projectServers?: readonly string[]
  skillRoots?: readonly string[]
  permissionHook?: ZCodePermissionHookSpec | null
}

export interface ZCodeSessionConfigDir {
  readonly dir: string
  readonly configFile: string
  writeConfig(config: Record<string, unknown>): Promise<void>
  writePrivateFile(relativePath: string, content: string, mode?: number): Promise<string>
  remove(): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pathFor(platform: Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** Expands a leading `~` or `~/` against `realHome` so paths stay valid under an isolated home. */
export function expandZCodeUserPath(raw: string, realHome: string, platform: Platform): string {
  const p = pathFor(platform)
  if (raw === '~') return p.resolve(realHome)
  if (raw.startsWith('~/') || (platform === 'win32' && raw.startsWith('~\\'))) {
    return p.join(p.resolve(realHome), raw.slice(2))
  }
  return raw
}

/** Whether a detected ZCode CLI version supports HTTP/SSE/stdio MCP config injection. */
export function supportsZCodeMcp(version: string | null | undefined): boolean {
  if (!version) return false
  return versionAtLeast(version, ZCODE_MCP_MIN_VERSION)
}

/** Normalizes a server or tool identifier the same way ZCode's MCP descriptor does. */
export function sanitizeZCodeMcpName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_')
  return sanitized.length > 0 ? sanitized : 'unknown'
}

/** Builds ZCode's canonical registered tool name (`mcp__<server>__<tool>`). */
export function zcodeMcpToolName(serverName: string, toolName: string): string {
  return `mcp__${sanitizeZCodeMcpName(serverName)}__${sanitizeZCodeMcpName(toolName)}`
}

/**
 * Parses a ZCode MCP tool name (`mcp__<server>__<tool>`) back into its server and tool names.
 * Pass `serverNames` (mapping sanitized server names to original names) to recover un-sanitized
 * server identifiers.
 */
export function parseZCodeMcpToolName(
  toolName: string,
  serverNames?: ReadonlyMap<string, string>,
): { server: string; tool: string } | null {
  if (!toolName.startsWith('mcp__')) return null
  const rest = toolName.slice(5)
  const sep = rest.indexOf('__')
  if (sep <= 0 || sep + 2 >= rest.length) return null
  const sanitizedServer = rest.slice(0, sep)
  const tool = rest.slice(sep + 2)
  if (!sanitizedServer || !tool) return null
  return { server: serverNames?.get(sanitizedServer) ?? sanitizedServer, tool }
}

/** Maps a Kettu `McpServer` to ZCode's strict `mcp.servers.<name>` JSON schema. */
export function toZCodeMcpServer(server: McpServer): ZCodeMcpServerConfig {
  if (server.type === 'stdio') {
    const env: Record<string, string> = {}
    for (const item of server.env) env[item.name] = item.value
    return {
      type: 'stdio',
      command: server.command,
      ...(server.args.length > 0 ? { args: [...server.args] } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      enabled: true,
    }
  }
  const headers: Record<string, string> = {}
  for (const item of server.headers) headers[item.name] = item.value
  return {
    type: server.type,
    url: server.url,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    enabled: true,
  }
}

/** Collects ZCode-normalized tool names that Kettu's injected servers mark as `autoAllow`. */
export function zcodeAutoAllowedMcpTools(servers: readonly McpServer[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const server of servers) {
    if (server.type === 'stdio') continue
    for (const tool of server.autoAllow ?? []) {
      const normalized = zcodeMcpToolName(server.name, tool)
      if (!seen.has(normalized)) {
        seen.add(normalized)
        out.push(normalized)
      }
    }
  }
  return out
}

/** Reads the user's existing `~/.zcode/cli/config.json` without modifying it. */
export async function readZCodeUserConfig(
  realHome: string,
  platform: Platform,
): Promise<Record<string, unknown>> {
  const p = pathFor(platform)
  const file = p.join(realHome, '.zcode', 'cli', 'config.json')
  try {
    const raw = await readFile(file, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Builds an isolated per-session `config.json` object that preserves the user's non-conflicting
 * ZCode settings while pinning storage/DB paths to `realHome`, injecting Kettu's MCP servers and
 * `autoAllow` tools, suppressing replaced/project servers, and optionally attaching Kettu's
 * `PreToolUse` permission hook.
 */
export function buildZCodeSessionConfig(input: ZCodeSessionConfigInput): Record<string, unknown> {
  const p = pathFor(input.platform)
  const realHome = p.resolve(input.realHome)
  const base = input.baseConfig
  const out: Record<string, unknown> = { ...base }

  // Pin storage dir and SQLite session DB to the real home so `--resume`, plugins and memory stay
  // durable across session config teardown and Kettu restarts.
  const existingStorage = isRecord(base.storage) ? base.storage : {}
  const storage: Record<string, unknown> = { ...existingStorage }
  const envStorageDir = nonEmpty(getEnv(input.env, ZCODE_STORAGE_DIR_VAR, input.platform))
  if (!envStorageDir) {
    const configuredDir = nonEmpty(existingStorage.dir)
    storage.dir = configuredDir
      ? expandZCodeUserPath(configuredDir, realHome, input.platform)
      : p.join(realHome, '.zcode')
  } else if (typeof storage.dir === 'string') {
    storage.dir = expandZCodeUserPath(storage.dir, realHome, input.platform)
  }
  const envSessionDb =
    nonEmpty(getEnv(input.env, ZCODE_SESSION_DB_PATH_VAR, input.platform)) ??
    nonEmpty(getEnv(input.env, ZCODE_SESSION_DB_VAR, input.platform))
  if (!envSessionDb) {
    const configuredDb = nonEmpty(existingStorage.sessionDbPath)
    storage.sessionDbPath = configuredDb
      ? expandZCodeUserPath(configuredDb, realHome, input.platform)
      : p.join(realHome, '.zcode', 'cli', 'db', 'db.sqlite')
  } else if (typeof storage.sessionDbPath === 'string') {
    storage.sessionDbPath = expandZCodeUserPath(storage.sessionDbPath, realHome, input.platform)
  }
  out.storage = storage

  // Expand user home references in network/plugins/skills and keep loopback unproxied for HTTP MCP.
  if (isRecord(base.network)) {
    const network: Record<string, unknown> = { ...base.network }
    if (typeof network.caCertFile === 'string') {
      network.caCertFile = expandZCodeUserPath(network.caCertFile, realHome, input.platform)
    }
    if (nonEmpty(network.httpProxy)) {
      network.noProxy = mergeLoopbackNoProxy(nonEmpty(network.noProxy) ?? '')
    }
    out.network = network
  }
  if (isRecord(base.plugins) && Array.isArray(base.plugins.dirs)) {
    out.plugins = {
      ...base.plugins,
      dirs: base.plugins.dirs.map((dir) =>
        typeof dir === 'string' ? expandZCodeUserPath(dir, realHome, input.platform) : dir,
      ),
    }
  }
  if (isRecord(base.skills) || (input.skillRoots && input.skillRoots.length > 0)) {
    const existingSkills = isRecord(base.skills) ? base.skills : {}
    const existingRoots = Array.isArray(existingSkills.roots)
      ? existingSkills.roots
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => expandZCodeUserPath(item, realHome, input.platform))
      : []
    const extraRoots = (input.skillRoots ?? []).filter((item) => item.trim().length > 0)
    const combinedRoots = [...new Set([...existingRoots, ...extraRoots])]
    out.skills = {
      ...existingSkills,
      ...(combinedRoots.length > 0 ? { roots: combinedRoots } : {}),
    }
  }

  // Merge MCP servers: user servers as baseline, suppressed/replaced servers disabled so they
  // also shadow same-named workspace servers, then Kettu-injected servers on top.
  const existingMcp = isRecord(base.mcp) ? base.mcp : {}
  const existingServers = isRecord(existingMcp.servers) ? existingMcp.servers : {}
  const servers: Record<string, unknown> = { ...existingServers }

  const injectedNames = new Set(input.mcpServers.map((server) => server.name))
  const suppressedNames = new Set<string>(input.projectServers ?? [])
  for (const server of input.mcpServers) {
    for (const replaced of server.replaces ?? []) suppressedNames.add(replaced)
  }
  for (const name of suppressedNames) {
    if (injectedNames.has(name)) continue
    const existing = servers[name]
    if (isRecord(existing)) {
      servers[name] = { ...existing, enabled: false }
    } else {
      servers[name] = {
        type: 'http',
        url: DISABLED_SERVER_PLACEHOLDER_URL,
        enabled: false,
      }
    }
  }
  for (const server of input.mcpServers) {
    servers[server.name] = toZCodeMcpServer(server)
  }
  if (Object.keys(servers).length > 0 || isRecord(base.mcp)) {
    out.mcp = { ...existingMcp, servers }
  }
  if (input.mcpServers.length > 0) {
    const existingFeatures = isRecord(base.features) ? base.features : {}
    out.features = { ...existingFeatures, mcp: true }
  }

  // Append Kettu `autoAllow` MCP tool names to `permission.allowedTools` without altering mode.
  const autoAllowTools = zcodeAutoAllowedMcpTools(input.mcpServers)
  if (autoAllowTools.length > 0) {
    const existingPerm = isRecord(base.permission) ? base.permission : {}
    const existingAllowed = Array.isArray(existingPerm.allowedTools)
      ? existingPerm.allowedTools.filter((item): item is string => typeof item === 'string')
      : []
    out.permission = {
      ...existingPerm,
      allowedTools: [...new Set([...existingAllowed, ...autoAllowTools])],
    }
  }

  // Wire Kettu's PreToolUse permission hook without accidentally enabling disabled user hooks.
  if (input.permissionHook) {
    const timeoutMs = input.permissionHook.timeoutMs ?? 3_600_000
    const existingHooks = isRecord(base.hooks) ? base.hooks : null
    const carryUserHooks = existingHooks?.enabled === true
    const existingEvents =
      carryUserHooks && isRecord(existingHooks.events) ? { ...existingHooks.events } : {}
    const existingPreToolUse = Array.isArray(existingEvents.PreToolUse)
      ? existingEvents.PreToolUse
      : []
    const existingTimeout =
      carryUserHooks && typeof existingHooks.timeoutMs === 'number' && existingHooks.timeoutMs > 0
        ? existingHooks.timeoutMs
        : 0
    const kettuHookMatcher = {
      hooks: [
        {
          type: 'process',
          command: input.permissionHook.command,
          ...(input.permissionHook.args && input.permissionHook.args.length > 0
            ? { args: [...input.permissionHook.args] }
            : {}),
          timeoutMs,
          onError: 'deny',
        },
      ],
    }
    out.hooks = {
      ...(carryUserHooks ? existingHooks : {}),
      enabled: true,
      timeoutMs: Math.max(existingTimeout, timeoutMs),
      events: {
        ...existingEvents,
        PreToolUse: [kettuHookMatcher, ...existingPreToolUse],
      },
    }
  }

  return out
}

async function mirrorOptionalUserPath(
  source: string,
  target: string,
  kind: 'file' | 'dir',
  platform: Platform,
): Promise<void> {
  let info
  try {
    info = await stat(source)
  } catch {
    return
  }
  if (kind === 'file' ? !info.isFile() : !info.isDirectory()) return
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  try {
    await lstat(target)
    return
  } catch {
    // Target does not exist yet.
  }
  try {
    await symlink(
      source,
      target,
      platform === 'win32' ? (kind === 'dir' ? 'junction' : 'file') : undefined,
    )
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (platform === 'win32' && kind === 'file' && code === 'EPERM') {
      await copyFile(source, target).catch(() => {})
    }
  }
}

async function removeDirWithRetries(dir: string): Promise<void> {
  for (let attempt = 0; attempt <= REMOVE_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
      const delay = REMOVE_RETRY_DELAYS_MS[attempt]
      if (!RETRYABLE_REMOVE_CODES.has(code) || delay === undefined) return
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/**
 * Creates a private 0o700 isolated home directory for one ZCode session, mirrors non-MCP user
 * instruction/skill/command entries without touching `~/.agents/mcp.json`, and writes
 * `<dir>/.zcode/cli/config.json` with mode 0o600.
 */
export async function createZCodeSessionConfigDir(input: {
  parentDir?: string | null
  realHome: string
  platform: Platform
}): Promise<ZCodeSessionConfigDir> {
  const parent = input.parentDir ?? os.tmpdir()
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(path.join(parent, 'kettu-zcode-config-'))
  if (input.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {})
  }
  const zcodeDir = path.join(dir, '.zcode')
  const cliDir = path.join(zcodeDir, 'cli')
  const configFile = path.join(cliDir, 'config.json')
  try {
    await mkdir(cliDir, { recursive: true, mode: 0o700 })
    if (input.platform !== 'win32') {
      await chmod(zcodeDir, 0o700).catch(() => {})
      await chmod(cliDir, 0o700).catch(() => {})
    }
    const p = pathFor(input.platform)
    const realHome = p.resolve(input.realHome)
    await Promise.all([
      mirrorOptionalUserPath(
        p.join(realHome, '.zcode', 'AGENTS.md'),
        path.join(zcodeDir, 'AGENTS.md'),
        'file',
        input.platform,
      ),
      mirrorOptionalUserPath(
        p.join(realHome, '.zcode', 'skills'),
        path.join(zcodeDir, 'skills'),
        'dir',
        input.platform,
      ),
      mirrorOptionalUserPath(
        p.join(realHome, '.zcode', 'commands'),
        path.join(zcodeDir, 'commands'),
        'dir',
        input.platform,
      ),
      mirrorOptionalUserPath(
        p.join(realHome, '.agents', 'skills'),
        path.join(dir, '.agents', 'skills'),
        'dir',
        input.platform,
      ),
      mirrorOptionalUserPath(
        p.join(realHome, '.agents', 'commands'),
        path.join(dir, '.agents', 'commands'),
        'dir',
        input.platform,
      ),
    ])
  } catch (error) {
    await removeDirWithRetries(dir)
    throw error
  }

  let removed = false
  return {
    dir,
    configFile,
    async writeConfig(config: Record<string, unknown>): Promise<void> {
      if (removed) return
      await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      if (input.platform !== 'win32') {
        await chmod(configFile, 0o600).catch(() => {})
      }
    },
    async writePrivateFile(relativePath: string, content: string, mode = 0o600): Promise<string> {
      if (removed) throw new Error('ZCode session config directory has been removed')
      const target = path.join(dir, relativePath)
      const resolvedDir = path.resolve(dir)
      const resolvedTarget = path.resolve(target)
      if (!resolvedTarget.startsWith(`${resolvedDir}${path.sep}`)) {
        throw new Error(`Refusing to write outside ZCode session config dir: ${relativePath}`)
      }
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, content, { encoding: 'utf8', mode })
      if (input.platform !== 'win32') {
        await chmod(target, mode).catch(() => {})
      }
      return target
    },
    async remove(): Promise<void> {
      if (removed) return
      removed = true
      await removeDirWithRetries(dir)
    },
  }
}
