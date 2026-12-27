// 估算 Antigravity (agy) 会话可加载的 Skills 与 MCP 工具定义占用的上下文 token。
// agy 1.5.16 尚未在 ACP 或非交互模式下暴露 `/context` 的完整分类拆解，
// 因此参考 Codex 的 ContextEstimates 方案：
// 1. Skills：优先调用只读的 `agy -p "/skills" --output-format json`（带目录级短缓存与登录态防护），
//    失败时回退扫描 agy 约定的磁盘技能目录 frontmatter；
// 2. MCP servers：合并会话传入的 MCP servers 与 `~/.gemini/config/mcp_config.json`，
//    对 HTTP MCP server 发起轻量只读 `tools/list` 估算工具 schema 大小，
//    对 stdio server 仅列出名称并将估算值置为 null（避免产生启动子进程的副作用）。

import { access, open, readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import type { ContextBreakdown, ContextDefinitionEstimate, ContextEstimates } from '@shared/context'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from '../adapter-install'
import type { McpServer } from '../connection'
import type { Env } from '../find-command'
import { frontmatter } from '../marketplace/frontmatter'
import { collectPaginatedItems } from '../mcp-router/pagination'
import { fetchThrough } from '../network'
import type { LogFn } from '../storage'
import { sqliteWalStatSignature, statSqliteWithWal } from './agy-sqlite'
import {
  mapAgyContextBreakdown,
  readAgyContextSnapshotFromDb,
  readAgyMaxGenIdxFromDb,
  type AgyContextSnapshot,
} from './agy-sqlite-queries'
import { agyConversationDbFile, DEFAULT_AGY_APP_DATA_DIR } from './agy-store'
import { runAgyWorkerRequest } from './agy-worker-client'

export { mapAgyContextBreakdown, type AgyContextSnapshot }

const UTF8_BYTES_PER_TOKEN = 4
const SKILLS_TIMEOUT_MS = 15_000
const SKILLS_CACHE_MS = 60_000
const MCP_TIMEOUT_MS = 5_000
const SKILL_FILE = 'SKILL.md'
const SKILL_FRONTMATTER_BYTES = 16 * 1024
const SIGN_IN_PROMPT = /Authentication required/i
/** 禁用 agy 后台自动更新检查，避免 Windows 弹出 `--bg-updater` 控制台窗口。 */
const DISABLE_AUTO_UPDATE = 'AGY_CLI_DISABLE_AUTO_UPDATE'

function silentCliEnv(env: Env, platform: Platform): Env {
  const next: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (platform === 'win32' && key.toUpperCase() === DISABLE_AUTO_UPDATE) continue
    next[key] = value
  }
  next[DISABLE_AUTO_UPDATE] = 'true'
  return next
}

export interface AgyContextReadOptions {
  /** Minimum `gen_metadata.idx` required to treat stored breakdown rows as current. */
  minGenIdx?: number | null
}

const AGY_CONTEXT_CACHE_LIMIT = 64
/** 按会话 SQLite+WAL 文件签名缓存 maxGenIdx 与上下文快照，避免高并发会话反复同步开库和解码 protobuf。 */
const agyMaxGenIdxCache = new Map<string, { sig: string; value: number | null }>()
const agyContextSnapshotCache = new Map<string, { sig: string; value: AgyContextSnapshot }>()

function setBoundedAgyCache<V>(cache: Map<string, V>, key: string, value: V): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > AGY_CONTEXT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** Reads the newest valid `gen_metadata.idx` currently persisted for an agy conversation. */
export async function readAgyMaxGenIdx(
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): Promise<number | null> {
  const dbFile = agyConversationDbFile(sessionId, home, appDataDir)
  if (!dbFile) return null
  try {
    const dbStat = await statSqliteWithWal(dbFile)
    if (!dbStat) {
      agyMaxGenIdxCache.delete(dbFile)
      return null
    }
    const sig = sqliteWalStatSignature(dbStat)
    const cached = agyMaxGenIdxCache.get(dbFile)
    if (cached && cached.sig === sig) {
      setBoundedAgyCache(agyMaxGenIdxCache, dbFile, cached)
      return cached.value
    }
    const fromWorker = await runAgyWorkerRequest<number | null>({ op: 'maxGenIdx', dbFile })
    const value = fromWorker.handled ? fromWorker.value : await readAgyMaxGenIdxFromDb(dbFile)
    setBoundedAgyCache(agyMaxGenIdxCache, dbFile, { sig, value })
    return value
  } catch {
    return null
  }
}

/**
 * Reads an agy session's newest non-stale `ContextBreakdown` together with the current max `gen_metadata.idx`.
 * Ignores pre-compaction rows right after a CHECKPOINT and refuses lagging reads when a newer PLANNER_RESPONSE
 * in `steps` is still waiting on its `gen_metadata` flush.
 */
export async function readAgyContextSnapshot(
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
  now = Date.now(),
  options: AgyContextReadOptions = {},
): Promise<AgyContextSnapshot> {
  const dbFile = agyConversationDbFile(sessionId, home, appDataDir)
  if (!dbFile) return { breakdown: null, maxGenIdx: null }
  const cacheKey = `${dbFile}\0${options.minGenIdx ?? ''}`
  try {
    const dbStat = await statSqliteWithWal(dbFile)
    if (!dbStat) {
      agyContextSnapshotCache.delete(cacheKey)
      return { breakdown: null, maxGenIdx: null }
    }
    const sig = sqliteWalStatSignature(dbStat)
    const cached = agyContextSnapshotCache.get(cacheKey)
    if (cached && cached.sig === sig) {
      setBoundedAgyCache(agyContextSnapshotCache, cacheKey, cached)
      const { breakdown, maxGenIdx } = cached.value
      return breakdown ? { breakdown: { ...breakdown, observedAt: now }, maxGenIdx } : cached.value
    }
    const minGenIdx = options.minGenIdx ?? null
    const fromWorker = await runAgyWorkerRequest<AgyContextSnapshot>({
      op: 'contextSnapshot',
      dbFile,
      now,
      minGenIdx,
    })
    const snapshot = fromWorker.handled
      ? fromWorker.value
      : await readAgyContextSnapshotFromDb(dbFile, now, minGenIdx)
    setBoundedAgyCache(agyContextSnapshotCache, cacheKey, { sig, value: snapshot })
    return snapshot
  } catch {
    return { breakdown: null, maxGenIdx: null }
  }
}

/**
 * Reads the official context breakdown from the latest `gen_metadata` in `conversations/<sessionId>.db`.
 * Returns null when the conversation database is absent or lacks breakdown fields.
 */
export async function readAgyContextBreakdown(
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
  now = Date.now(),
  options: AgyContextReadOptions = {},
): Promise<ContextBreakdown | null> {
  const snapshot = await readAgyContextSnapshot(sessionId, home, appDataDir, now, options)
  return snapshot.breakdown
}

const estimatedTokens = (bytes: number): number => Math.ceil(bytes / UTF8_BYTES_PER_TOKEN)

function bySize(a: ContextDefinitionEstimate, b: ContextDefinitionEstimate): number {
  return (b.tokens ?? -1) - (a.tokens ?? -1) || a.name.localeCompare(b.name)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface AgySkillEntry {
  name: string
  description: string
  path: string
  modelInvocable: boolean
  plugin?: string
  pluginDir?: string
}

/** Collects every bare and plugin-qualified command name an agy skill may be reported under. */
export function agySkillCommandNames(entries: readonly AgySkillEntry[]): Set<string> {
  const names = new Set<string>()
  for (const entry of entries) {
    const name = entry.name.trim()
    if (!name) continue
    names.add(name)
    const colon = name.lastIndexOf(':')
    if (colon > 0 && colon + 1 < name.length) {
      names.add(name.slice(colon + 1))
    } else {
      if (entry.pluginDir) names.add(`${entry.pluginDir}:${name}`)
      if (entry.plugin) names.add(`${entry.plugin}:${name}`)
    }
  }
  return names
}

/** 按 agy 系统提示 `<skills>` 段的实际呈现格式估算每项可调用 skill 的 token 数。 */
export function estimateAgySkills(skills: readonly AgySkillEntry[]): ContextDefinitionEstimate[] {
  return skills
    .filter((skill) => skill.modelInvocable)
    .map(({ name, description, path: file }) => ({
      name,
      tokens: estimatedTokens(Buffer.byteLength(`- ${name} (${file}): ${description}\n`)),
    }))
    .sort(bySize)
}

/** 解析 `agy -p "/skills" --output-format json` 的输出；结构不匹配时返回 null。 */
export function parseAgySkillsReply(reply: unknown): AgySkillEntry[] | null {
  if (!isRecord(reply) || reply.status !== 'SUCCESS') return null
  const command = isRecord(reply.command) ? reply.command : null
  if (command?.name !== 'skills' || !isRecord(command.data)) return null
  if (!Array.isArray(command.data.skills)) return null
  const entries: AgySkillEntry[] = []
  for (const item of command.data.skills) {
    if (!isRecord(item) || typeof item.name !== 'string' || item.name.trim() === '') continue
    const plugin =
      typeof item.plugin === 'string' && item.plugin.trim() !== '' ? item.plugin.trim() : undefined
    entries.push({
      name: item.name.trim(),
      description: typeof item.description === 'string' ? item.description : '',
      path: typeof item.path === 'string' ? item.path : '',
      modelInvocable: item.model_invocable !== false,
      ...(plugin ? { plugin } : {}),
    })
  }
  return entries
}

/** 从 MCP `tools/list` 返回的 tools 列表估算定义占用的 token 数。 */
export function estimateMcpToolList(
  tools: readonly unknown[],
  options?: { lazy?: boolean },
): number | null {
  const lazy = options?.lazy === true
  let bytes = 0
  for (const item of tools) {
    if (!isRecord(item) || typeof item.name !== 'string') return null
    const schema = item.inputSchema ?? item.parameters
    if (schema !== undefined && !isRecord(schema)) return null
    const eager = !lazy || (isRecord(item._meta) && item._meta['antigravity/alwaysLoad'] === true)
    if (!eager) {
      bytes += Buffer.byteLength(`${item.name}\n`)
      continue
    }
    bytes += Buffer.byteLength(
      JSON.stringify({
        name: item.name,
        description: typeof item.description === 'string' ? item.description : '',
        parameters: schema ?? {},
      }),
    )
  }
  return estimatedTokens(bytes)
}

/** 从 agy 的 `~/.gemini/config/mcp_config.json` 读取已启用的 MCP 服务器列表。 */
export async function readAgyMcpConfig(home: string): Promise<McpServer[]> {
  const file = path.join(home, '.gemini', 'config', 'mcp_config.json')
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return []
  }
  const servers = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : null
  if (!servers) return []
  const out: McpServer[] = []
  for (const [name, value] of Object.entries(servers)) {
    if (!isRecord(value) || value.disabled === true) continue
    const url =
      typeof value.serverUrl === 'string'
        ? value.serverUrl
        : typeof value.url === 'string'
          ? value.url
          : null
    if (url) {
      const headers = isRecord(value.headers)
        ? Object.entries(value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
            .map(([key, val]) => ({ name: key, value: val }))
        : []
      const type = value.type === 'sse' ? 'sse' : 'http'
      out.push({ type, name, url, headers })
      continue
    }
    if (typeof value.command === 'string' && value.command !== '') {
      const args = Array.isArray(value.args)
        ? value.args.filter((arg): arg is string => typeof arg === 'string')
        : []
      const env = isRecord(value.env)
        ? Object.entries(value.env)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
            .map(([key, val]) => ({ name: key, value: val }))
        : []
      out.push({ type: 'stdio', name, command: value.command, args, env })
    }
  }
  return out
}

async function readHead(file: string): Promise<string | null> {
  let handle
  try {
    handle = await open(file, 'r')
    if (!(await handle.stat()).isFile()) return null
    const buf = Buffer.alloc(SKILL_FRONTMATTER_BYTES)
    const { bytesRead } = await handle.read(buf, 0, SKILL_FRONTMATTER_BYTES, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

const WORKSPACE_DOT_DIRS = ['.agents', '.agent', '_agents', '_agent'] as const
const PLUGIN_MANIFEST_PATHS = [
  ['plugin.json'],
  ['.antigravity-plugin', 'plugin.json'],
  ['.gemini-plugin', 'plugin.json'],
] as const
const MAX_WORKSPACE_ANCESTOR_DEPTH = 32
const MAX_CONFIG_INHERIT_DEPTH = 8

interface AgyPluginManifest {
  name: string
  disabled: boolean
}

interface AgyConfigFilter {
  includeOnly?: readonly string[]
  exclude?: readonly string[]
  allowSuffixInclude: boolean
}

interface AgyPathConfigEntry {
  path: string
  includeOnly?: string[]
  exclude?: string[]
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/')
}

function stringArrayOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return out.length > 0 ? out : undefined
}

function matchesSuffixPattern(dirPath: string, entryName: string, pattern: string): boolean {
  if (!pattern.includes('/')) return entryName === pattern
  const normalized = toPosixPath(dirPath)
  return normalized.endsWith(pattern)
}

function matchesEntryIncludePattern(entryName: string, pattern: string): boolean {
  const normalized = toPosixPath(pattern)
  if (normalized.startsWith('/') || normalized.split('/').includes('..')) return false
  return entryName === normalized
}

function passesConfigFilters(
  dirPath: string,
  entryName: string,
  filters: readonly AgyConfigFilter[],
): boolean {
  for (const filter of filters) {
    if (filter.exclude?.some((pattern) => matchesSuffixPattern(dirPath, entryName, pattern))) {
      return false
    }
    if (filter.includeOnly && filter.includeOnly.length > 0) {
      const matched = filter.allowSuffixInclude
        ? filter.includeOnly.some((pattern) => matchesSuffixPattern(dirPath, entryName, pattern))
        : filter.includeOnly.some((pattern) => matchesEntryIncludePattern(entryName, pattern))
      if (!matched) return false
    }
  }
  return true
}

function parsePathEntries(raw: unknown): AgyPathConfigEntry[] {
  if (!Array.isArray(raw)) return []
  const out: AgyPathConfigEntry[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.path !== 'string') continue
    const rawPath = item.path.trim()
    if (!rawPath) continue
    const includeOnly = stringArrayOf(item.include_only)
    const exclude = stringArrayOf(item.exclude)
    out.push({
      path: rawPath,
      ...(includeOnly ? { includeOnly } : {}),
      ...(exclude ? { exclude } : {}),
    })
  }
  return out
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

/** Walks up from `cwd` to the enclosing `.git` root; stays on `[cwd]` outside a git repo. */
async function workspaceAncestorChain(cwd: string): Promise<{ dirs: string[]; repoRoot: string }> {
  const resolved = path.resolve(cwd)
  const chain: string[] = []
  let current = resolved
  for (let depth = 0; depth < MAX_WORKSPACE_ANCESTOR_DEPTH; depth++) {
    chain.push(depth === 0 ? cwd : current)
    if (await pathExists(path.join(current, '.git'))) {
      return { dirs: chain, repoRoot: current }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return { dirs: [cwd], repoRoot: resolved }
}

async function resolveAgyConfigPath(
  rawPath: string,
  home: string,
  anchorDir: string,
  repoRoot: string,
): Promise<string> {
  if (rawPath === '~') return home
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(home, rawPath.slice(2))
  }
  if (path.isAbsolute(rawPath)) return path.normalize(rawPath)
  const local = path.resolve(anchorDir, rawPath)
  if (anchorDir === repoRoot || (await pathExists(local))) return local
  return path.resolve(repoRoot, rawPath)
}

/** Reads per-plugin enable/disable overrides from agy `config.json`. */
async function readAgyPluginOverrides(
  home: string,
  geminiDir?: string,
): Promise<Map<string, boolean>> {
  const overrides = new Map<string, boolean>()
  const files = new Set([
    ...(geminiDir ? [path.join(geminiDir, 'config', 'config.json')] : []),
    path.join(home, '.gemini', 'config', 'config.json'),
  ])
  for (const file of files) {
    const text = await readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    let parsed: unknown
    try {
      parsed = parseJsonc(text) as unknown
    } catch {
      continue
    }
    const plugins = isRecord(parsed) && isRecord(parsed.plugins) ? parsed.plugins : null
    if (!plugins) continue
    for (const [dirName, value] of Object.entries(plugins)) {
      if (overrides.has(dirName)) continue
      if (isRecord(value) && typeof value.enabled === 'boolean') {
        overrides.set(dirName, value.enabled)
      }
    }
  }
  return overrides
}

async function readPluginManifest(
  pluginDir: string,
  fallbackName: string,
): Promise<AgyPluginManifest | null> {
  for (const rel of PLUGIN_MANIFEST_PATHS) {
    const text = await readFile(path.join(pluginDir, ...rel), 'utf8').catch(() => null)
    if (text === null) continue
    let parsed: unknown
    try {
      parsed = parseJsonc(text) as unknown
    } catch {
      return { name: fallbackName, disabled: false }
    }
    const record = isRecord(parsed) ? parsed : null
    const name =
      typeof record?.name === 'string' && record.name.trim() !== ''
        ? record.name.trim()
        : fallbackName
    return { name, disabled: record?.disabled === true }
  }
  return null
}

/** Scans agy built-in, user, plugin, JSON-configured, and workspace skill directories on disk. */
export async function scanAgySkillsOnDisk(
  cwd: string,
  home: string,
  geminiDir?: string,
): Promise<AgySkillEntry[]> {
  const [{ dirs: workspaceDirs, repoRoot }, pluginOverrides] = await Promise.all([
    workspaceAncestorChain(cwd),
    readAgyPluginOverrides(home, geminiDir),
  ])
  const [firstWorkspace, ...ancestorWorkspaces] = workspaceDirs

  const directSkillRoots = [
    ...new Set([
      path.join(firstWorkspace!, '.agents', 'skills'),
      path.join(firstWorkspace!, '.agent', 'skills'),
      path.join(firstWorkspace!, '_agents', 'skills'),
      path.join(firstWorkspace!, '_agent', 'skills'),
      path.join(cwd, '.gemini', 'skills'),
      path.join(cwd, '.gemini', 'config', 'skills'),
      ...ancestorWorkspaces.flatMap((dir) =>
        WORKSPACE_DOT_DIRS.map((dot) => path.join(dir, dot, 'skills')),
      ),
      ...(geminiDir
        ? [
            path.join(geminiDir, 'skills'),
            path.join(geminiDir, 'config', 'skills'),
            path.join(geminiDir, 'antigravity-cli', 'builtin', 'skills'),
          ]
        : []),
      path.join(home, '.agents', 'skills'),
      path.join(home, '.agent', 'skills'),
      path.join(home, '_agents', 'skills'),
      path.join(home, '_agent', 'skills'),
      path.join(home, '.gemini', 'skills'),
      path.join(home, '.gemini', 'config', 'skills'),
      path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'),
    ]),
  ]

  const pluginRoots = [
    ...new Set([
      ...workspaceDirs.flatMap((dir) =>
        WORKSPACE_DOT_DIRS.map((dot) => path.join(dir, dot, 'plugins')),
      ),
      path.join(cwd, '.gemini', 'plugins'),
      path.join(cwd, '.gemini', 'config', 'plugins'),
      ...(geminiDir
        ? [
            path.join(geminiDir, 'plugins'),
            path.join(geminiDir, 'config', 'plugins'),
            path.join(geminiDir, 'antigravity-cli', 'builtin', 'plugins'),
          ]
        : []),
      ...WORKSPACE_DOT_DIRS.map((dot) => path.join(home, dot, 'plugins')),
      path.join(home, '.gemini', 'plugins'),
      path.join(home, '.gemini', 'config', 'plugins'),
      path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'plugins'),
    ]),
  ]

  const configAnchors: { dir: string; anchor: string; root: string }[] = []
  const seenConfigDirs = new Set<string>()
  const addConfigAnchor = (dir: string, anchor: string, root: string): void => {
    const key = path.resolve(dir)
    if (seenConfigDirs.has(key)) return
    seenConfigDirs.add(key)
    configAnchors.push({ dir, anchor, root })
  }
  for (const dir of workspaceDirs) {
    for (const dot of WORKSPACE_DOT_DIRS) {
      addConfigAnchor(path.join(dir, dot), dir, repoRoot)
    }
  }
  addConfigAnchor(path.join(cwd, '.gemini', 'config'), cwd, repoRoot)
  if (geminiDir) addConfigAnchor(path.join(geminiDir, 'config'), geminiDir, geminiDir)
  addConfigAnchor(path.join(home, '.gemini', 'config'), home, home)

  const seenStandalone = new Set<string>()
  const seenPluginSkills = new Set<string>()
  const out: AgySkillEntry[] = []

  const scanSkillFolder = async (
    root: string,
    options: {
      plugin?: string
      pluginDir?: string
      filters?: readonly AgyConfigFilter[]
    } = {},
  ): Promise<void> => {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.')) continue
      const entryDir = path.join(root, entry.name)
      if (options.filters && !passesConfigFilters(entryDir, entry.name, options.filters)) continue
      const file = path.join(entryDir, SKILL_FILE)
      const text = await readHead(file)
      if (text === null) continue
      const fields = frontmatter(text)
      const name = (fields.name ?? entry.name).trim() || entry.name
      if (options.pluginDir) {
        const pluginKey = `${options.pluginDir}\0${name}`
        if (seenPluginSkills.has(pluginKey)) continue
        seenPluginSkills.add(pluginKey)
      } else {
        if (seenStandalone.has(name)) continue
        seenStandalone.add(name)
      }
      out.push({
        name,
        description: (fields.description ?? '').replace(/\s+/g, ' ').trim(),
        path: file,
        modelInvocable: true,
        ...(options.plugin ? { plugin: options.plugin } : {}),
        ...(options.pluginDir ? { pluginDir: options.pluginDir } : {}),
      })
    }
  }

  const scanPluginsFolder = async (
    root: string,
    filters?: readonly AgyConfigFilter[],
  ): Promise<void> => {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.')) continue
      const pluginDirPath = path.join(root, entry.name)
      if (filters && !passesConfigFilters(pluginDirPath, entry.name, filters)) continue
      const manifest = await readPluginManifest(pluginDirPath, entry.name)
      if (!manifest) continue
      const enabled = pluginOverrides.get(entry.name) ?? !manifest.disabled
      if (!enabled) continue
      await scanSkillFolder(path.join(pluginDirPath, 'skills'), {
        plugin: manifest.name,
        pluginDir: entry.name,
      })
    }
  }

  const visitedSkillConfigs = new Set<string>()
  const visitedPluginConfigs = new Set<string>()

  const scanJsonConfig = async (
    file: string,
    kind: 'skills' | 'plugins',
    anchorDir: string,
    rootDir: string,
    inheritedFilters: readonly AgyConfigFilter[],
    depth: number,
  ): Promise<void> => {
    if (depth > MAX_CONFIG_INHERIT_DEPTH) return
    const normalizedFile = path.resolve(file)
    const visited = kind === 'skills' ? visitedSkillConfigs : visitedPluginConfigs
    if (visited.has(normalizedFile)) return
    visited.add(normalizedFile)
    const text = await readFile(file, 'utf8').catch(() => null)
    if (text === null) return
    let parsed: unknown
    try {
      parsed = parseJsonc(text) as unknown
    } catch {
      return
    }
    if (!isRecord(parsed)) return
    for (const parent of parsePathEntries(parsed.inherits)) {
      const target = await resolveAgyConfigPath(parent.path, home, anchorDir, rootDir)
      const nextFilters: AgyConfigFilter[] =
        parent.includeOnly || parent.exclude
          ? [
              ...inheritedFilters,
              {
                ...(parent.includeOnly ? { includeOnly: parent.includeOnly } : {}),
                ...(parent.exclude ? { exclude: parent.exclude } : {}),
                allowSuffixInclude: true,
              },
            ]
          : [...inheritedFilters]
      await scanJsonConfig(target, kind, path.dirname(target), rootDir, nextFilters, depth + 1)
    }
    for (const entry of parsePathEntries(parsed.entries)) {
      const target = await resolveAgyConfigPath(entry.path, home, anchorDir, rootDir)
      const nextFilters: AgyConfigFilter[] =
        entry.includeOnly || entry.exclude
          ? [
              ...inheritedFilters,
              {
                ...(entry.includeOnly ? { includeOnly: entry.includeOnly } : {}),
                ...(entry.exclude ? { exclude: entry.exclude } : {}),
                allowSuffixInclude: false,
              },
            ]
          : [...inheritedFilters]
      if (kind === 'skills') {
        await scanSkillFolder(target, { filters: nextFilters })
      } else {
        await scanPluginsFolder(target, nextFilters)
      }
    }
  }

  for (const root of directSkillRoots) {
    await scanSkillFolder(root)
  }
  for (const { dir, anchor, root } of configAnchors) {
    await scanJsonConfig(path.join(dir, 'skills.json'), 'skills', anchor, root, [], 0)
  }
  for (const root of pluginRoots) {
    await scanPluginsFolder(root)
  }
  for (const { dir, anchor, root } of configAnchors) {
    await scanJsonConfig(path.join(dir, 'plugins.json'), 'plugins', anchor, root, [], 0)
  }
  return out
}

/** 解析 Streamable HTTP 返回的 JSON 或 SSE data 行中的 JSON-RPC 响应体。 */
function parseMcpResponse(body: string, contentType: string | null): unknown {
  if (contentType?.includes('text/event-stream')) {
    const lines = body.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim()
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        return JSON.parse(payload) as unknown
      } catch {
        // 继续尝试更早的一条 data
      }
    }
    return null
  }
  try {
    return JSON.parse(body) as unknown
  } catch {
    return null
  }
}

export type FetchFn = typeof globalThis.fetch

/** 通过只读 Streamable HTTP JSON-RPC 读取单个 HTTP MCP server 的工具定义并估算 token。 */
async function probeHttpMcpTools(
  server: Extract<McpServer, { url: string }>,
  fetchFn: FetchFn,
  log?: LogFn,
  lazy?: boolean,
): Promise<number | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), MCP_TIMEOUT_MS)
  timer.unref?.()
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  for (const header of server.headers) baseHeaders[header.name] = header.value

  let sessionId: string | null = null
  try {
    const post = async (payload: object) => {
      const headers = sessionId ? { ...baseHeaders, 'mcp-session-id': sessionId } : baseHeaders
      const response = await fetchFn(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const sid = response.headers.get('mcp-session-id')
      if (sid) sessionId = sid
      if (!response.ok) return null
      return parseMcpResponse(await response.text(), response.headers.get('content-type'))
    }

    await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'Kettu', version: '1.0.0' },
      },
    })
    let requestId = 2
    let firstPageFailed = false
    const tools = await collectPaginatedItems<unknown>({
      serverName: server.name,
      log,
      keyOf: (item) => (isRecord(item) && typeof item.name === 'string' ? item.name : null),
      fetchPage: async (cursor) => {
        const listed = await post({
          jsonrpc: '2.0',
          id: requestId++,
          method: 'tools/list',
          params: cursor === undefined ? {} : { cursor },
        })
        const result = isRecord(listed) && isRecord(listed.result) ? listed.result : null
        if (!result || !Array.isArray(result.tools)) {
          if (cursor === undefined) firstPageFailed = true
          return { items: [], nextCursor: undefined }
        }
        return {
          items: result.tools,
          nextCursor: typeof result.nextCursor === 'string' ? result.nextCursor : undefined,
        }
      },
    })
    if (firstPageFailed) return null
    return estimateMcpToolList(tools, { lazy })
  } catch {
    return null
  } finally {
    if (sessionId) {
      // 尽量释放临时建立的 MCP HTTP 会话，避免在服务端残留。
      void fetchFn(server.url, {
        method: 'DELETE',
        headers: { ...baseHeaders, 'mcp-session-id': sessionId },
      }).catch(() => {})
    }
    clearTimeout(timer)
  }
}

export interface AgyContextDeps {
  program?: string
  args?: readonly string[]
  env?: Env
  platform?: Platform
  home?: string
  geminiDir?: string
  run?: (options: ProgramOptions) => Promise<ProgramRun>
  fetch?: FetchFn
  log?: LogFn
  now?: () => number
  /**
   * Whether spawning a short-lived `agy -p "/skills"` subprocess is currently safe.
   * When false, `readSkills` falls back to scanning skill files on disk without spawning `agy`.
   */
  canSpawnCli?: () => boolean
  /** Whether the running agy version loads MCP tools lazily unless marked `antigravity/alwaysLoad`. */
  lazyMcp?: boolean | (() => boolean)
}

/** 缓存每个工作目录的 skills 查询结果，避免用户重复开关弹窗时反复拉起 agy 进程。 */
export class AgyContextEstimator {
  private readonly skillsCache = new Map<
    string,
    { at: number; items: ContextDefinitionEstimate[] }
  >()
  private readonly now: () => number

  constructor(private readonly deps: AgyContextDeps = {}) {
    this.now = deps.now ?? Date.now
  }

  async read(cwd: string, sessionServers: readonly McpServer[] = []): Promise<ContextEstimates> {
    const [skills, mcpServers] = await Promise.all([
      this.readSkills(cwd),
      this.readMcpServers(sessionServers),
    ])
    return { skills, mcpServers }
  }

  private async readSkills(cwd: string): Promise<ContextDefinitionEstimate[] | null> {
    const cached = this.skillsCache.get(cwd)
    if (cached && this.now() - cached.at < SKILLS_CACHE_MS) return cached.items

    const cliAllowed = this.deps.canSpawnCli?.() ?? true
    if (cliAllowed) {
      const viaCli = await this.readSkillsFromCli(cwd)
      if (viaCli !== null) {
        const items = estimateAgySkills(viaCli)
        this.skillsCache.set(cwd, { at: this.now(), items })
        return items
      }
    }

    const home = this.deps.home ?? os.homedir()
    const scanned = await scanAgySkillsOnDisk(cwd, home, this.deps.geminiDir).catch(() => null)
    if (!scanned) return null
    const items = estimateAgySkills(scanned)
    // Leave the cache empty when CLI probing was skipped for busy sessions so the next idle read
    // can query `agy -p "/skills"` instead of reusing the disk fallback.
    if (cliAllowed) this.skillsCache.set(cwd, { at: this.now(), items })
    return items
  }

  private async readSkillsFromCli(cwd: string): Promise<AgySkillEntry[] | null> {
    if (!this.deps.program) return null
    const abort = new AbortController()
    let signIn = false
    const platform = this.deps.platform ?? (process.platform as Platform)
    const run = await (this.deps.run ?? runProgram)({
      program: this.deps.program,
      args: [...(this.deps.args ?? []), '-p', '/skills', '--output-format', 'json'],
      cwd,
      env: silentCliEnv(this.deps.env ?? {}, platform),
      platform,
      timeoutMs: SKILLS_TIMEOUT_MS,
      signal: abort.signal,
      onOutput: (text) => {
        if (signIn || !SIGN_IN_PROMPT.test(text)) return
        signIn = true
        abort.abort()
      },
    })
    if (signIn || run.timedOut || run.error || run.code !== 0) return null
    try {
      return parseAgySkillsReply(JSON.parse(run.stdout) as unknown)
    } catch {
      return null
    }
  }

  private async readMcpServers(
    sessionServers: readonly McpServer[],
  ): Promise<ContextDefinitionEstimate[]> {
    const home = this.deps.home ?? os.homedir()
    const configServers = await readAgyMcpConfig(home)
    // 会话显式传入的 MCP 服务器优先级更高，按名称去重。
    const merged = new Map<string, McpServer>()
    for (const server of sessionServers) merged.set(server.name, server)
    for (const server of configServers) {
      if (!merged.has(server.name)) merged.set(server.name, server)
    }
    const fetchFn = this.deps.fetch ?? fetchThrough(() => this.deps.env ?? {}, this.deps.platform)
    const lazyMcp =
      typeof this.deps.lazyMcp === 'function' ? this.deps.lazyMcp() : this.deps.lazyMcp === true
    const estimates = await Promise.all(
      [...merged.values()].map(async (server): Promise<ContextDefinitionEstimate> => {
        if (server.type !== 'http') return { name: server.name, tokens: null }
        return {
          name: server.name,
          tokens: await probeHttpMcpTools(server, fetchFn, this.deps.log, lazyMcp),
        }
      }),
    )
    return estimates.sort(bySize)
  }
}
