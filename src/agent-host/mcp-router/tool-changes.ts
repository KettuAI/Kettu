// The tool definitions each library server's user accepted, and what the server lists now. A
// server that changes a tool's description or parameters after it was added, or lists a new one,
// could steer an agent before the user sees it, so for a server from an untrusted source the
// router holds such tools back until the user accepts them. The first list Kettu sees of a server,
// on adding it or after an upgrade, counts as accepted. Kept in the host's state, one entry per
// server, removed with the server.

import { createHash } from 'node:crypto'
import path from 'node:path'
import { runOf, type MarketServer } from '@shared/marketplace'
import type {
  McpToolChanges,
  McpToolDefinition,
  McpToolDiff,
  McpToolGuard,
} from '@shared/mcp-insight'
import { canonicalJson, normalizeInputSchema } from '@shared/mcp-tool-schema'
import { JsonFile, type LogFn } from '../storage'
import { isRecord } from './jsonrpc'

export interface ServerTools {
  /** The definitions the user accepted, by name. */
  accepted: Record<string, McpToolDefinition>
  /** The definitions the server listed last, by name. */
  latest: Record<string, McpToolDefinition>
  /** When the server first listed something not accepted, while it still does. */
  since: number | null
}

export interface ToolsFile {
  version: 1
  servers: Record<string, ServerTools>
}

/** How the server's tools were seen: a full list, or a later page of one the router passed on. */
export type Sighting = 'list' | 'page'

/** How the id of a folder's own server starts, which the host registers as a session attaches. */
export const PROJECT_SERVER = 'project:'

export const MAX_TOOL_SERVERS = 500
export const MAX_SERVER_TOOLS = 2_000
/** The most read back of one server, as JSON. */
export const MAX_TOOLS_BYTES = 8 * 1024 * 1024

const REGISTRY_ID = /^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/
type PackageRunner = 'npx' | 'bunx' | 'uvx' | 'pnpx'
const PACKAGE_RUNNERS = new Set<PackageRunner>(['npx', 'bunx', 'uvx', 'pnpx'])
const EXACT_NPM = /^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/i
const EXACT_PYPI = /^[A-Za-z0-9._-]+==\d+(?:\.\d+)*(?:[-+.][0-9A-Za-z.-]+)?$/

/**
 * Boolean runner flags allowed before the pinned package specifier (and before `--`).
 * Unknown or value-taking flags before the target are rejected so registry, index, alternate
 * package, or config overrides cannot masquerade as a pinned server.
 */
const SAFE_RUNNER_FLAGS: Record<PackageRunner, ReadonlySet<string>> = {
  npx: new Set(['-y', '--yes', '-q', '--quiet']),
  bunx: new Set(['-y', '--yes', '-q', '--quiet', '--bun', '-b']),
  pnpx: new Set(['-y', '--yes', '-q', '--quiet']),
  uvx: new Set(['-q', '--quiet', '--no-progress', '--isolated']),
}

/**
 * Runner flags that override registries, indexes, package sources, config files, or execution
 * behavior when appearing before `--` (including after the target, where `npx` still parses them).
 */
const OVERRIDE_LONG_FLAGS = new Set([
  '--registry',
  '--index',
  '--index-url',
  '--default-index',
  '--extra-index-url',
  '--find-links',
  '--no-index',
  '--index-strategy',
  '--allow-insecure-host',
  '--keyring-provider',
  '--package',
  '--from',
  '--with',
  '--with-editable',
  '--with-requirements',
  '--constraints',
  '--build-constraints',
  '--overrides',
  '--requirements',
  '--editable',
  '--userconfig',
  '--globalconfig',
  '--config',
  '--config-file',
  '--no-config',
  '--env-file',
  '--call',
  '--shell',
  '--shell-mode',
  '--script-shell',
  '--node-arg',
  '--node-options',
  '--preload',
  '--prefix',
  '--cache',
  '--cache-dir',
  '--workspace',
  '--workspaces',
  '--include-workspace-root',
  '--directory',
  '--project',
  '--python',
  '--torch-backend',
  '--allow-build',
  '--allow-scripts',
  '--dangerously-allow-all-scripts',
])

const RUNTIME_OVERRIDE_ENV = new Set([
  'home',
  'userprofile',
  'xdg_config_home',
  'appdata',
  'localappdata',
  'programdata',
  'node_options',
  'node_path',
  'pythonpath',
  'pythonstartup',
  'pythonuserbase',
  'pythonhome',
  'virtual_env',
  'ld_preload',
  'ld_library_path',
  'dyld_insert_libraries',
  'dyld_library_path',
  'npmrc',
  'bunfig',
  'index_url',
  'extra_index_url',
  'default_index',
  'find_links',
])

const RUNNER_ENV_PREFIX_RE = /^(?:npm|pnpm|bun|pip|uv|yarn)_/
const RUNNER_OVERRIDE_TOKEN_RE =
  /(?:registry|index|find_links|config|npmrc|bunfig|env_file|constraint|override|insecure|trusted_host|keyring|cache|store|prefix|project|working_dir|tool_dir|mirror|source|offline|prerelease|resolution|python|pypy|torch|install|shell|script|preload|target|requirements|home)/

function isOverrideRunnerFlag(arg: string): boolean {
  if (!arg.startsWith('-') || arg === '-') return false
  const eq = arg.indexOf('=')
  const rawFlag = eq === -1 ? arg : arg.slice(0, eq)
  if (rawFlag.startsWith('--')) {
    const flag = rawFlag.toLowerCase()
    if (OVERRIDE_LONG_FLAGS.has(flag)) return true
    return (
      flag.endsWith(':registry') ||
      flag.startsWith('--config.') ||
      flag.startsWith('--npm-config-') ||
      flag.includes('registry') ||
      flag.includes('index-url')
    )
  }
  return /[pcfiwrbC]/.test(rawFlag.slice(1))
}

function isOverrideRunnerEnvKey(name: string): boolean {
  const key = name.trim().toLowerCase()
  if (key === '') return false
  if (RUNTIME_OVERRIDE_ENV.has(key)) return true
  if (
    key.startsWith('npm_config_') ||
    key.startsWith('pnpm_config_') ||
    key.startsWith('bun_config_') ||
    key.startsWith('pip_')
  ) {
    return true
  }
  return RUNNER_ENV_PREFIX_RE.test(key) && RUNNER_OVERRIDE_TOKEN_RE.test(key)
}

function pinnedRunnerArgs(runner: PackageRunner, args: readonly string[]): boolean {
  const safeBeforeTarget = SAFE_RUNNER_FLAGS[runner]
  let i = 0
  let sawSeparator = false

  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') {
      sawSeparator = true
      i++
      break
    }
    if (arg.startsWith('-')) {
      if (!safeBeforeTarget.has(arg)) return false
      i++
      continue
    }
    break
  }

  const target = args[i]
  if (target === undefined) return false
  const exact = runner === 'uvx' ? EXACT_PYPI : EXACT_NPM
  if (!exact.test(target)) return false
  i++

  if (sawSeparator) return true

  for (; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') return true
    if (isOverrideRunnerFlag(arg)) return false
  }
  return true
}

/**
 * Whether a plugin's server runs a fixed version: a program inside the plugin's own folder, which
 * changes only with the plugin, or a package pinned to one exact version from its default registry
 * without registry, index, package, or config overrides in `args` or `env`.
 */
export function pinnedPluginServer(server: MarketServer): boolean {
  if (server.source !== 'plugin' || server.spec.type !== 'stdio') return false
  const { command, args, env } = server.spec
  const root = env.findLast((value) => value.name === 'PLUGIN_ROOT')
  if (root && 'value' in root && root.value) {
    const inside = path.relative(root.value, command)
    if (
      path.isAbsolute(command) &&
      inside !== '' &&
      inside !== '..' &&
      !inside.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(inside)
    ) {
      return true
    }
  }
  const runner = path
    .basename(command)
    .replace(/\.(cmd|exe)$/i, '')
    .toLowerCase()
  if (!PACKAGE_RUNNERS.has(runner as PackageRunner)) return false
  if (env.some((entry) => isOverrideRunnerEnvKey(entry.name))) return false
  return pinnedRunnerArgs(runner as PackageRunner, args)
}

/**
 * What a change of a server's tools does. Only a registry entry, whose namespace the registry
 * verified, and a plugin's pinned server are trusted; community listings, servers added by hand
 * or imported, and projects' servers are held back. One each agent runs itself is out of reach.
 */
export function toolGuard(server: MarketServer): McpToolGuard {
  if (server.spec.type === 'stdio' && runOf(server).mode === 'agent') return 'by-agent'
  return trustedSource(server) ? 'note' : 'hold'
}

/** The names of the tools held back from agents, without those turned off anyway. */
export function heldTools(server: MarketServer, changes: McpToolChanges | null): string[] {
  if (!changes || changes.guard !== 'hold') return []
  return [...changes.added, ...changes.changed].filter((name) => !server.toolsOff?.includes(name))
}

export function trustedSource(server: MarketServer): boolean {
  if (server.source === 'registry') return REGISTRY_ID.test(server.id) && !server.importedFrom
  return pinnedPluginServer(server)
}

/** What a tool's definition is compared by: its description and parameters, keys in order. */
export function toolDigest(tool: McpToolDefinition): string {
  const shape = {
    description: tool.description ?? '',
    inputSchema: normalizeInputSchema(tool.inputSchema ?? null),
  }
  return createHash('sha256').update(canonicalJson(shape)).digest('hex')
}

/** A listed tool as Kettu keeps it, or null for one without a name. */
export function definitionOf(tool: unknown): McpToolDefinition | null {
  if (!isRecord(tool) || typeof tool.name !== 'string' || tool.name === '') return null
  return {
    name: tool.name,
    ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
    ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
  }
}

/** The definitions by name, made from entries so that a tool named `__proto__` stays one. */
function byName(tools: readonly McpToolDefinition[]): Record<string, McpToolDefinition> {
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]))
}

/** The tool of that name, and never what every object has, such as `constructor`. */
function toolOf(
  tools: Readonly<Record<string, McpToolDefinition>>,
  name: string,
): McpToolDefinition | undefined {
  return Object.hasOwn(tools, name) ? tools[name] : undefined
}

function definitions(tools: readonly unknown[]): Record<string, McpToolDefinition> {
  return byName(tools.slice(0, MAX_SERVER_TOOLS).flatMap((tool) => definitionOf(tool) ?? []))
}

function readDefinitions(raw: unknown): Record<string, McpToolDefinition> | null {
  if (!isRecord(raw)) return null
  const out: McpToolDefinition[] = []
  for (const [name, value] of Object.entries(raw).slice(0, MAX_SERVER_TOOLS)) {
    const definition = definitionOf(value)
    if (!definition || definition.name !== name) return null
    out.push(definition)
  }
  return byName(out)
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

/** The file's servers, each dropped on its own when it is not what Kettu wrote. */
export function parseToolsFile(data: Record<string, unknown>): ToolsFile | string {
  if (!isRecord(data.servers)) return 'servers is not an object'
  const servers: ToolsFile['servers'] = {}
  for (const [id, raw] of Object.entries(data.servers).slice(0, MAX_TOOL_SERVERS)) {
    if (!isRecord(raw)) continue
    const accepted = readDefinitions(raw.accepted)
    const latest = readDefinitions(raw.latest)
    const since = raw.since === null || typeof raw.since === 'number' ? raw.since : undefined
    if (!accepted || !latest || since === undefined) continue
    const entry: ServerTools = { accepted, latest, since }
    // Dropping a server would make its next list count as accepted, so one too large to read
    // back keeps nothing accepted instead, and every tool it lists waits for the user.
    servers[id] = bytes(entry) <= MAX_TOOLS_BYTES ? entry : { accepted: {}, latest: {}, since: 0 }
  }
  return { version: 1, servers }
}

export function toolsFile(userDataPath: string, log: LogFn): JsonFile<ToolsFile> {
  return new JsonFile<ToolsFile>({
    file: path.join(userDataPath, 'state', 'mcp-tools.json'),
    version: 1,
    migrations: {},
    parse: parseToolsFile,
    empty: () => ({ version: 1, servers: {} }),
    log,
    compact: true,
  })
}

type Change = 'added' | 'changed'

/** What a viewer saw of a server's changed tools: the digest of each one's definition, by name. */
export type ShownTools = ReadonlyMap<string, string>

const digests = new WeakMap<McpToolDefinition, string>()

function digestOf(tool: McpToolDefinition): string {
  let digest = digests.get(tool)
  if (digest === undefined) {
    digest = toolDigest(tool)
    digests.set(tool, digest)
  }
  return digest
}

function changeOf(entry: ServerTools, tool: McpToolDefinition): Change | null {
  const accepted = toolOf(entry.accepted, tool.name)
  if (!accepted) return 'added'
  return digestOf(accepted) === digestOf(tool) ? null : 'changed'
}

function summaryOf(entry: ServerTools): { added: string[]; changed: string[]; removed: string[] } {
  const added: string[] = []
  const changed: string[] = []
  for (const tool of Object.values(entry.latest)) {
    const change = changeOf(entry, tool)
    if (change === 'added') added.push(tool.name)
    else if (change === 'changed') changed.push(tool.name)
  }
  const removed = Object.keys(entry.accepted).filter((name) => !toolOf(entry.latest, name))
  return { added, changed, removed }
}

/** Stands for the definitions that wait, so that one the server changes again gives another. */
function revisionOf(entry: ServerTools): string {
  const waiting = Object.values(entry.latest)
    .filter((tool) => changeOf(entry, tool) !== null)
    .map((tool) => [tool.name, digestOf(tool)])
  return createHash('sha256').update(JSON.stringify(waiting.toSorted())).digest('hex').slice(0, 32)
}

/** The accepted tools and what each server lists now, in memory and written behind. */
export class ToolChanges {
  private data: ToolsFile = { version: 1, servers: {} }
  /** Servers whose accepted list a listing is filling in page by page. */
  private readonly seeding = new Set<string>()
  /** The digests of the definitions each viewer was last shown, by viewer and server. */
  private readonly shown = new Map<string, Map<string, ShownTools>>()

  constructor(
    private readonly file: JsonFile<ToolsFile> | null,
    private readonly options: {
      /** How a server's tools differ from what was accepted changed: clients and agents hear. */
      changed?(serverId: string): void
      /**
       * The same tools wait, one of them with another definition: only clients hear. An agent has
       * none of them, and one that listed them again could have the server change them each time.
       */
      redefined?(serverId: string): void
      now?: () => number
    } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  async load(): Promise<void> {
    if (this.file) this.data = await this.file.load()
  }

  /**
   * The server listed `tools`. With nothing accepted yet, they are what is accepted: the list
   * the check sees on adding it, or the first one after an upgrade. A later page of the router's
   * first list adds to it; a later page of any other list adds to what it lists now.
   */
  seen(serverId: string, tools: readonly unknown[], how: Sighting): void {
    const listed = definitions(tools)
    const entry = this.data.servers[serverId]
    if (!entry) {
      if (how === 'page') return
      this.seeding.add(serverId)
      this.put(serverId, { accepted: listed, latest: listed, since: null })
      return
    }
    if (how === 'page' && this.seeding.has(serverId)) {
      const accepted = { ...entry.accepted, ...listed }
      this.put(serverId, { accepted, latest: { ...entry.latest, ...listed }, since: entry.since })
      return
    }
    if (how === 'list') this.seeding.delete(serverId)
    const latest = how === 'page' ? { ...entry.latest, ...listed } : listed
    this.update(serverId, entry, latest)
  }

  private update(serverId: string, entry: ServerTools, latest: ServerTools['latest']): void {
    const before = summaryOf(entry)
    const next: ServerTools = { ...entry, latest }
    const differs = Object.values(latest).some((tool) => changeOf(entry, tool) !== null)
    next.since = differs ? (entry.since ?? this.now()) : null
    if (canonicalJson(next) === canonicalJson(entry)) return
    this.put(serverId, next)
    if (canonicalJson(before) !== canonicalJson(summaryOf(next))) {
      this.options.changed?.(serverId)
    } else if (revisionOf(entry) !== revisionOf(next)) this.options.redefined?.(serverId)
  }

  /** How a listed tool differs from what was accepted; null when it does not or nothing was. */
  change(serverId: string, tool: unknown): Change | null {
    const entry = this.data.servers[serverId]
    const definition = definitionOf(tool)
    if (!entry || !definition) return null
    return changeOf(entry, definition)
  }

  /**
   * How a tool an agent calls by name differs, from what the server listed last. A name never
   * listed or accepted counts as new once anything was accepted.
   */
  changeByName(serverId: string, name: string): Change | null {
    const entry = this.data.servers[serverId]
    if (!entry) return null
    const latest = toolOf(entry.latest, name)
    if (latest) return changeOf(entry, latest)
    return toolOf(entry.accepted, name) ? null : 'added'
  }

  /** How a server's tools differ from what was accepted, or null when they do not. */
  changes(serverId: string, guard: McpToolGuard): McpToolChanges | null {
    const entry = this.data.servers[serverId]
    if (!entry) return null
    const { added, changed, removed } = summaryOf(entry)
    if (added.length === 0 && changed.length === 0) return null
    return {
      serverId,
      guard,
      added,
      changed,
      removed,
      since: entry.since ?? this.now(),
      revision: revisionOf(entry),
    }
  }

  /** What the server listed last, or null before Kettu saw it list anything. */
  latest(serverId: string): McpToolDefinition[] | null {
    const entry = this.data.servers[serverId]
    return entry ? Object.values(entry.latest) : null
  }

  /** Each changed tool as accepted and as listed now, for the review window. */
  diff(serverId: string): McpToolDiff[] {
    const entry = this.data.servers[serverId]
    if (!entry) return []
    const out: McpToolDiff[] = []
    for (const tool of Object.values(entry.latest)) {
      const kind = changeOf(entry, tool)
      if (!kind) continue
      const before = toolOf(entry.accepted, tool.name) ?? null
      out.push({ name: tool.name, kind, before, after: tool, digest: digestOf(tool) })
    }
    for (const [name, before] of Object.entries(entry.accepted)) {
      if (!toolOf(entry.latest, name)) out.push({ name, kind: 'removed', before, after: null })
    }
    return out
  }

  /** `diff`, for a viewer whose acceptance may not say itself what it was shown. */
  show(serverId: string, viewer: string): McpToolDiff[] {
    const found = this.diff(serverId)
    const servers = this.shown.get(viewer) ?? new Map<string, ShownTools>()
    this.shown.set(viewer, servers)
    servers.set(
      serverId,
      new Map(found.flatMap(({ name, digest }) => (digest ? [[name, digest]] : []))),
    )
    return found
  }

  shownTo(viewer: string, serverId: string): ShownTools {
    return this.shown.get(viewer)?.get(serverId) ?? new Map()
  }

  /**
   * The user accepted these tools as they were `shown`; the tools gone from the server are
   * forgotten with them. When the server lists one of them another way by now, or it was never
   * shown, none is accepted: the user has yet to see what that would let through.
   */
  accept(
    serverId: string,
    names: readonly string[],
    shown: ShownTools,
  ): 'accepted' | 'unchanged' | 'not-shown' {
    const entry = this.data.servers[serverId]
    if (!entry) return 'unchanged'
    const took = names.flatMap((name) => {
      const tool = toolOf(entry.latest, name)
      return tool && changeOf(entry, tool) !== null ? [tool] : []
    })
    if (took.some((tool) => shown.get(tool.name) !== digestOf(tool))) return 'not-shown'
    const kept = Object.values(entry.accepted).filter((tool) => toolOf(entry.latest, tool.name))
    if (took.length === 0 && kept.length === Object.keys(entry.accepted).length) return 'unchanged'
    const accepted = byName([...kept, ...took])
    const next: ServerTools = { accepted, latest: entry.latest, since: entry.since }
    const differs = Object.values(next.latest).some((tool) => changeOf(next, tool) !== null)
    next.since = differs ? entry.since : null
    this.put(serverId, next)
    this.options.changed?.(serverId)
    return 'accepted'
  }

  /**
   * Only the servers the library still keeps stay, and every folder's own server: the router
   * knows one only once a session in its folder attaches, so its accepted tools outlive a restart.
   * Its id changes with its content, so what was accepted never stands for a changed server.
   */
  keep(serverIds: ReadonlySet<string>): void {
    const gone = Object.keys(this.data.servers).filter(
      (id) => !serverIds.has(id) && !id.startsWith(PROJECT_SERVER),
    )
    if (gone.length === 0) return
    const servers = { ...this.data.servers }
    for (const id of gone) {
      delete servers[id]
      this.seeding.delete(id)
      for (const shown of this.shown.values()) shown.delete(id)
    }
    this.data = { version: 1, servers }
    this.file?.save(this.data)
  }

  async flush(): Promise<void> {
    await this.file?.flush()
  }

  private put(serverId: string, entry: ServerTools): void {
    this.data = { version: 1, servers: { ...this.data.servers, [serverId]: entry } }
    this.file?.save(this.data)
  }
}
