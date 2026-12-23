// What a folder declares for itself that an agent would run or change: the MCP servers of every
// harness's project files, which Kettu runs once the user agrees, and, per harness, the rest of
// its project settings (plugins, hooks, commands, environment, providers), which wait for the same
// answer. Only names, commands and addresses are shown on the card; values never are.

import { createHash, randomBytes } from 'node:crypto'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { parse as parseJsonc } from 'jsonc-parser'
import type { HarnessId } from '@shared/agents'
import type { McpSpec, McpValue } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import type { DeclaredItem, DeclaredMcpServer } from '@shared/thread'
import { readMcpConfig } from './marketplace/mcp-discovery'
import { claudeProjectMcpPaths, projectMcpConfigPaths } from './marketplace/mcp-config-paths'
import type { ConfiguredMcp } from './marketplace/mcp-config'

const TARGET_CHARS = 300
const MAX_FILE_BYTES = 1024 * 1024
const MAX_LISTED = 200
/** 对齐 OpenCode `SkillScan.scan` 的最大目录扫描深度。 */
const SKILL_SCAN_MAX_DEPTH = 6
const SKILL_FILE = 'SKILL.md'
const CODEX_SCAN_MAX_DEPTH = 8

/** A server a folder's own files declare, by its content digest, and how to run it. */
export interface FolderServer extends DeclaredMcpServer {
  digest: string
  namesDigest: string
  spec: McpSpec
  /** The values its files give, which Kettu passes to its process or requests and shows nowhere. */
  secrets: Record<string, string>
  /** The folder's files that declare it, relative to the folder. */
  files: string[]
}

/** What else the folder's files make one harness run or change, and a digest any change changes. */
export interface FolderSettings {
  harness: HarnessId
  items: DeclaredItem[]
  files: string[]
  digest: string
  /** Set when instruction files such as `AGENTS.md` are all the folder's trust would load. */
  instructionsOnly?: true
  /**
   * Set when the harness's own trust in the folder is asked about, whatever the folder declares:
   * it also decides how the harness asks for approvals there. Only the user gives that answer.
   */
  folderTrust?: true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clip(text: string): string {
  return text.length > TARGET_CHARS ? `${text.slice(0, TARGET_CHARS - 1)}…` : text
}

function sha(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/**
 * A server's content as its answer is kept: the command and arguments, or the URL, and its
 * variables and headers with their values, since one changed value such as `NODE_OPTIONS` can make
 * the same command run another program. Only this hash is kept, never a value.
 */
export function serverDigest(
  spec: McpSpec,
  secrets: Readonly<Record<string, string>> = {},
): string {
  const entries = (values: readonly McpValue[]) =>
    values
      .map((v): [string, string | null] => [
        v.name,
        'value' in v ? v.value : Object.hasOwn(secrets, v.name) ? secrets[v.name]! : null,
      ])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return sha(
    spec.type === 'stdio'
      ? ['stdio', spec.command, spec.args, entries(spec.env)]
      : ['http', spec.transport ?? 'streamable-http', spec.url, entries(spec.headers)],
  )
}

/** The digest an earlier version kept answers by, of the names alone, to take those answers over. */
export function namesDigest(spec: McpSpec): string {
  const names = (values: readonly { name: string }[]) => values.map((v) => v.name).sort()
  return sha(
    spec.type === 'stdio'
      ? ['stdio', spec.command, spec.args, names(spec.env)]
      : ['http', spec.transport ?? 'streamable-http', spec.url, names(spec.headers)],
  )
}

function targetOf(spec: McpSpec): string {
  return clip(spec.type === 'stdio' ? [spec.command, ...spec.args].join(' ') : spec.url)
}

/**
 * The servers `cwd`'s own files declare for any harness: `.mcp.json` there and in every folder
 * above it, the nearer one winning a name, and the other harnesses' project files in `cwd`. The
 * same server in several files is one.
 */
export async function folderServers(cwd: string, platform: Platform): Promise<FolderServer[]> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const root = p.resolve(cwd)
  const claude = claudeProjectMcpPaths(root, platform).reverse()
  const others = projectMcpConfigPaths(root, platform).filter(
    (file) => p.basename(file.path) !== '.mcp.json',
  )
  const byDigest = new Map<string, FolderServer>()
  const names = new Set<string>()
  const add = (configured: ConfiguredMcp, file: string): void => {
    const digest = serverDigest(configured.spec, configured.secrets)
    const relative = p.relative(root, file) || p.basename(file)
    const known = byDigest.get(digest)
    if (known) {
      if (!known.files.includes(relative)) known.files.push(relative)
      return
    }
    byDigest.set(digest, {
      name: configured.name,
      target: targetOf(configured.spec),
      digest,
      namesDigest: namesDigest(configured.spec),
      spec: configured.spec,
      secrets: { ...configured.secrets },
      files: [relative],
    })
  }
  for (const file of claude) {
    const read = await readMcpConfig(file)
    for (const server of read?.servers ?? []) {
      if (names.has(server.name)) continue
      names.add(server.name)
      add(server, file.path)
    }
  }
  for (const file of others) {
    const read = await readMcpConfig(file)
    for (const server of read?.servers ?? []) add(server, file.path)
  }
  return [...byDigest.values()]
}

/**
 * The folders a harness reads its project config from for `cwd`: `cwd` and each folder above it
 * up to the nearest one holding `.git`, or one of `markers`, farthest first; `cwd` alone where
 * there is none.
 */
export async function projectRoots(
  cwd: string,
  platform: Platform = process.platform as Platform,
  markers: readonly string[] = ['.git'],
): Promise<string[]> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const dirs: string[] = []
  let dir = p.resolve(cwd)
  for (;;) {
    dirs.push(dir)
    for (const marker of markers) {
      if (await exists(p.join(dir, marker))) return dirs.reverse()
    }
    const parent = p.dirname(dir)
    if (parent === dir) return [p.resolve(cwd)]
    dir = parent
  }
}

/** What the user's own Codex config says about finding a project's root and instructions. */
export interface CodexDiscovery {
  /** The names that mark a project's root; none keeps Codex to the session's folder. */
  markers: readonly string[]
  /** The instruction files looked for in each folder, the first one found winning. */
  instructions: readonly string[]
}

const CODEX_INSTRUCTIONS = ['AGENTS.override.md', 'AGENTS.md']
const CODEX_DISCOVERY: CodexDiscovery = { markers: ['.git'], instructions: CODEX_INSTRUCTIONS }

/** Reads `CodexDiscovery` from the user's own `config.toml`, Codex's defaults where it is silent. */
export async function codexDiscovery(
  configFile: string,
  platform: Platform = process.platform as Platform,
): Promise<CodexDiscovery> {
  const text = await readText(configFile, true)
  if (text === null) return CODEX_DISCOVERY
  let config: Record<string, unknown>
  try {
    config = parseToml(text) as Record<string, unknown>
  } catch {
    return CODEX_DISCOVERY
  }
  const strings = (value: unknown): string[] | null =>
    Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null
  // Codex takes file names alone here, never a path.
  const separators = platform === 'win32' ? /[/\\:\0]/ : /[/\0]/
  const fallbacks = (strings(config.project_doc_fallback_filenames) ?? []).filter(
    (name) => name !== '' && name !== '.' && name !== '..' && !separators.test(name),
  )
  return {
    markers: strings(config.project_root_markers) ?? CODEX_DISCOVERY.markers,
    instructions:
      Number(config.project_doc_max_bytes ?? 1) === 0
        ? []
        : [...new Set([...CODEX_INSTRUCTIONS, ...fallbacks])],
  }
}

/** The main checkout of the linked Git worktree at `root`, or null for any other folder. */
async function mainCheckout(root: string, platform: Platform): Promise<string | null> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const link = /^gitdir:\s*(.+?)\s*$/m.exec((await readText(p.join(root, '.git'))) ?? '')
  if (!link) return null
  const gitDir = p.resolve(root, link[1]!)
  const worktrees = p.dirname(await realpath(gitDir).catch(() => gitDir))
  const common = p.dirname(worktrees)
  if (p.basename(worktrees) !== 'worktrees' || p.basename(common) !== '.git') return null
  return p.dirname(common)
}

/**
 * Whether the user's own Codex config marks `cwd`, or a folder above it up to its project's or
 * repository's root, untrusted; for a linked worktree also its main checkout, whose trust Codex
 * applies to it. A thread's own trust level wins over the user's, so such a folder is never given
 * "trusted".
 */
export async function codexUntrusted(
  configFile: string,
  cwd: string,
  platform: Platform = process.platform as Platform,
): Promise<boolean> {
  const text = await readText(configFile)
  if (text === null) return false
  let projects: unknown
  try {
    projects = (parseToml(text) as Record<string, unknown>).projects
  } catch {
    return false
  }
  if (!isRecord(projects)) return false
  const p = platform === 'win32' ? path.win32 : path.posix
  const keyOf = (folder: string) =>
    platform === 'win32' ? p.resolve(folder).toLowerCase() : p.resolve(folder)
  const marked = new Set<string>()
  for (const [folder, entry] of Object.entries(projects)) {
    if (isRecord(entry) && entry.trust_level === 'untrusted') marked.add(keyOf(folder))
  }
  if (marked.size === 0) return false
  const { markers } = await codexDiscovery(configFile, platform)
  const repository = await projectRoots(cwd, platform)
  const main = await mainCheckout(repository[0]!, platform)
  const folders = new Set([
    ...repository,
    ...(await projectRoots(cwd, platform, markers)),
    ...(main ? [main] : []),
  ])
  for (const folder of folders) {
    const real = await realpath(folder).catch(() => folder)
    if (marked.has(keyOf(folder)) || marked.has(keyOf(real))) return true
  }
  return false
}

/**
 * Whether the user's own Grok trusts the repository `cwd` is in, by its trust store: Grok keeps a
 * folder's trust by its repository's root and then loads the folder's MCP servers itself.
 */
export async function grokTrusted(
  storeFile: string,
  cwd: string,
  platform: Platform = process.platform as Platform,
): Promise<boolean> {
  const text = await readText(storeFile)
  if (text === null) return false
  let folders: unknown
  try {
    folders = (parseToml(text) as Record<string, unknown>).folders
  } catch {
    return false
  }
  if (!isRecord(folders)) return false
  const p = platform === 'win32' ? path.win32 : path.posix
  const trusted = new Set<string>()
  for (const [folder, entry] of Object.entries(folders)) {
    if (isRecord(entry) && entry.trusted === true) trusted.add(p.resolve(folder))
  }
  for (const folder of await projectRoots(cwd, platform)) {
    const real = await realpath(folder).catch(() => folder)
    if (trusted.has(folder) || trusted.has(real)) return true
  }
  return false
}

/** Resolves Gemini CLI's `.gemini` directory honoring `GEMINI_CLI_HOME`. */
export function geminiConfigDir(
  home: string,
  variable: (name: string) => string | undefined,
  platform: Platform = process.platform as Platform,
): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = variable('GEMINI_CLI_HOME')?.trim() || home
  return p.join(base, '.gemini')
}

/** Resolves Gemini CLI's `trustedFolders.json` path honoring `GEMINI_CLI_TRUSTED_FOLDERS_PATH` and `GEMINI_CLI_HOME`. */
export function geminiTrustListPath(
  home: string,
  variable: (name: string) => string | undefined,
  platform: Platform = process.platform as Platform,
): string {
  const explicit = variable('GEMINI_CLI_TRUSTED_FOLDERS_PATH')?.trim()
  if (explicit) return explicit
  const p = platform === 'win32' ? path.win32 : path.posix
  return p.join(geminiConfigDir(home, variable, platform), 'trustedFolders.json')
}

/** Returns the environment variable forcing Gemini CLI into untrusted mode, if any. */
export function geminiForcedUntrustedEnv(
  variable: (name: string) => string | undefined,
): string | null {
  if (variable('GEMINI_RESTRICTED_MODE')?.trim() === 'true') return 'GEMINI_RESTRICTED_MODE=true'
  if (variable('GEMINI_CLI_TRUST_WORKSPACE')?.trim() === 'false') {
    return 'GEMINI_CLI_TRUST_WORKSPACE=false'
  }
  return null
}

/**
 * Whether the user's own Gemini CLI trusts `cwd`, as it decides: the user's variables first, then
 * its folder trust being off in the user's settings, then the most specific rule of its trust
 * list, a parent rule covering the folder it names the parent of. Unknown is not trusted.
 */
export async function geminiTrusted(
  files: { trustList: string; settings: string },
  cwd: string,
  variable: (name: string) => string | undefined,
  platform: Platform = process.platform as Platform,
): Promise<boolean> {
  if (variable('GEMINI_RESTRICTED_MODE') === 'true') return false
  const workspace = variable('GEMINI_CLI_TRUST_WORKSPACE')
  if (workspace === 'false') return false
  if (workspace === 'true') return true
  const settingsText = await readText(files.settings)
  if (settingsText !== null) {
    const settings: unknown = parseJsonc(settingsText, [], { allowTrailingComma: true })
    const security = isRecord(settings) && isRecord(settings.security) ? settings.security : {}
    if (isRecord(security.folderTrust) && security.folderTrust.enabled === false) return true
  }
  const text = await readText(files.trustList)
  if (text === null) return false
  const rules: unknown = parseJsonc(text, [], { allowTrailingComma: true })
  if (!isRecord(rules)) return false
  const p = platform === 'win32' ? path.win32 : path.posix
  const real = async (folder: string) => p.resolve(await realpath(folder).catch(() => folder))
  const norm = (folder: string) => (platform === 'win32' ? folder.toLowerCase() : folder)
  const location = norm(await real(cwd))
  let longest = -1
  let level: unknown
  for (const [rule, trust] of Object.entries(rules)) {
    const effective = norm(await real(trust === 'TRUST_PARENT' ? p.dirname(rule) : rule))
    const prefix = effective.endsWith(p.sep) ? effective : effective + p.sep
    const inside = location === effective || location.startsWith(prefix)
    if (inside && rule.length > longest) {
      longest = rule.length
      level = trust
    }
  }
  return level === 'TRUST_FOLDER' || level === 'TRUST_PARENT'
}

/**
 * Adds `folder` as `TRUST_FOLDER` in Gemini CLI's `trustedFolders.json` atomically, preserving all
 * existing entries. Returns the resolved path written as the trust rule key.
 */
export async function trustGeminiFolder(
  trustListFile: string,
  folder: string,
  platform: Platform = process.platform as Platform,
): Promise<string> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const resolved = p.resolve(await realpath(folder).catch(() => folder))
  const norm = (value: string) => (platform === 'win32' ? value.toLowerCase() : value)

  let rules: Record<string, unknown> = {}
  let existingText: string | null = null
  try {
    existingText = await readFile(trustListFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
  }
  if (existingText !== null && existingText.trim() !== '') {
    const parsed: unknown = parseJsonc(existingText, [], { allowTrailingComma: true })
    if (!isRecord(parsed)) {
      throw new Error(`Invalid Gemini CLI trustedFolders.json: ${trustListFile}`)
    }
    rules = { ...parsed }
  }

  // On Windows, reuse an existing case-equivalent key so we don't leave conflicting duplicates.
  const targetNorm = norm(resolved)
  let ruleKey = resolved
  if (platform === 'win32') {
    for (const existingKey of Object.keys(rules)) {
      if (norm(p.resolve(existingKey)) === targetNorm) {
        ruleKey = existingKey
        break
      }
    }
  }
  rules[ruleKey] = 'TRUST_FOLDER'

  await mkdir(p.dirname(trustListFile), { recursive: true, mode: 0o700 })
  const temp = `${trustListFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, `${JSON.stringify(rules, null, 2)}\n`, { mode: 0o600 })
  try {
    await rename(temp, trustListFile)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  return ruleKey
}

async function exists(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    () => false,
  )
}

async function readText(file: string, followLinks = false): Promise<string | null> {
  try {
    const info = await (followLinks ? stat(file) : lstat(file))
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return info.isFile() ? '' : null
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

/** 扫描 `dir` 下指定深度内的文件（相对 `base`），可跳过指定顶层子目录并受数量上限保护。 */
async function filesUnder(
  dir: string,
  base: string,
  platform: Platform,
  depth = 2,
  skipTopDirs?: ReadonlySet<string>,
) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const out: string[] = []
  const walk = async (folder: string, left: number, top: boolean): Promise<void> => {
    let entries
    try {
      entries = await readdir(folder, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_LISTED) return
      if (top && skipTopDirs?.has(entry.name)) continue
      const full = p.join(folder, entry.name)
      if (entry.isDirectory()) {
        if (left > 1 && entry.name !== 'node_modules') await walk(full, left - 1, false)
      } else out.push(p.relative(base, full))
    }
  }
  await walk(dir, depth, true)
  return out
}

/** 归一化路径后判断两个目录是否指向同一位置（用于排除全局技能目录）。 */
async function sameFolder(a: string, b: string, platform: Platform): Promise<boolean> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const normalize = async (dir: string): Promise<string> => {
    const resolved = p.resolve(await realpath(dir).catch(() => dir))
    return platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return (await normalize(a)) === (await normalize(b))
}

/**
 * 对齐 OpenCode `SkillScan.scan` 扫描技能目录：
 * - 根层（depth 0）直接收录 `*.md` 单文件技能；
 * - 任意层级命中 `SKILL.md` 即视为单个技能并停止继续深入（跳过 scripts/references 等辅助文件）；
 * - 跳过隐藏项与 `node_modules`，跟随软链并以祖先 realpath 集合防环，最深扫描 6 层。
 */
async function skillFilesUnder(
  dir: string,
  base: string,
  platform: Platform,
  limit = MAX_LISTED,
): Promise<string[]> {
  if (limit <= 0) return []
  const p = platform === 'win32' ? path.win32 : path.posix
  const keyOf = (resolved: string): string =>
    platform === 'win32' ? resolved.toLowerCase() : resolved
  const rootReal = await realpath(dir).catch(() => null)
  if (rootReal === null) return []
  const rootInfo = await stat(rootReal).catch(() => null)
  if (!rootInfo?.isDirectory()) return []

  const out: string[] = []
  const queue: { folder: string; depth: number; ancestors: ReadonlySet<string> }[] = [
    { folder: dir, depth: 0, ancestors: new Set([keyOf(rootReal)]) },
  ]
  for (const item of queue) {
    if (out.length >= limit) break
    let entries
    try {
      entries = await readdir(item.folder, { withFileTypes: true })
    } catch {
      continue
    }
    const visible = entries
      .filter((entry) => !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .sort((a, b) => a.name.localeCompare(b.name))

    // 解析符号链接目标类型，损坏软链自动跳过。
    const children: { name: string; full: string; kind: 'file' | 'dir' }[] = []
    for (const entry of visible) {
      const full = p.join(item.folder, entry.name)
      if (entry.isDirectory()) {
        children.push({ name: entry.name, full, kind: 'dir' })
      } else if (entry.isFile()) {
        children.push({ name: entry.name, full, kind: 'file' })
      } else if (entry.isSymbolicLink()) {
        const info = await stat(full).catch(() => null)
        if (info?.isDirectory()) children.push({ name: entry.name, full, kind: 'dir' })
        else if (info?.isFile()) children.push({ name: entry.name, full, kind: 'file' })
      }
    }

    const skillMd = children.find((child) => child.kind === 'file' && child.name === SKILL_FILE)
    if (skillMd) {
      out.push(p.relative(base, skillMd.full))
      continue
    }

    if (item.depth === 0) {
      for (const child of children) {
        if (out.length >= limit) break
        if (child.kind === 'file' && child.name.endsWith('.md')) {
          out.push(p.relative(base, child.full))
        }
      }
    }

    if (item.depth < SKILL_SCAN_MAX_DEPTH) {
      for (const child of children) {
        if (child.kind !== 'dir') continue
        const real = await realpath(child.full).catch(() => null)
        if (real === null) continue
        const key = keyOf(real)
        if (item.ancestors.has(key)) continue
        const nextAncestors = new Set(item.ancestors)
        nextAncestors.add(key)
        queue.push({ folder: child.full, depth: item.depth + 1, ancestors: nextAncestors })
      }
    }
  }
  return out.sort((a, b) => a.localeCompare(b))
}

/** 按文件名与内容生成摘要，任意改动都会令摘要变化。 */
async function filesDigest(
  base: string,
  files: readonly string[],
  platform: Platform,
  followLinks = false,
) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const parts: [string, string][] = []
  for (const file of files) {
    const text = await readText(p.join(base, file), followLinks)
    parts.push([file, text === null ? '' : sha(text)])
  }
  return parts
}

/** What a folder makes a harness run that nothing holds back, which the card only names. */
export interface FolderNotice {
  servers: DeclaredMcpServer[]
  items: DeclaredItem[]
  files: string[]
  digest: string
}

/** Where each harness that has no switch for a folder's own config finds what it runs. */
export const NOTICE_PLACES: Partial<
  Record<HarnessId, { kind: 'hook' | 'plugin'; folder: string; only?: string }[]>
> = {
  antigravity: [{ kind: 'hook', folder: '.agents', only: 'hooks.json' }],
  cline: [
    { kind: 'plugin', folder: '.cline/plugins' },
    { kind: 'hook', folder: '.clinerules/hooks' },
    { kind: 'hook', folder: '.cline/hooks' },
  ],
  copilot: [{ kind: 'hook', folder: '.github/hooks' }],
}

/**
 * What `cwd` and its repository's root make a harness run on its first message that no switch
 * holds back: Antigravity's hooks and MCP servers, Cline's plugins and hooks, Copilot's hooks.
 * Null for any other harness, or a folder with none of them.
 */
export async function folderNotice(
  harness: HarnessId,
  cwd: string,
  platform: Platform,
): Promise<FolderNotice | null> {
  const places = NOTICE_PLACES[harness]
  if (!places) return null
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const roots = [...new Set([base, (await projectRoots(cwd, platform))[0] ?? base])]
  const items: DeclaredItem[] = []
  const files: string[] = []
  const servers: DeclaredMcpServer[] = []
  for (const root of roots) {
    for (const place of places) {
      const folder = p.join(root, ...place.folder.split('/'))
      const found = (await filesUnder(folder, base, platform)).filter(
        (file) => !place.only || p.basename(file) === place.only,
      )
      for (const file of found) {
        items.push({ kind: place.kind, target: clip(file) })
        files.push(file)
      }
    }
    if (harness === 'antigravity') {
      const file = p.join(root, '.agents', 'mcp_config.json')
      const read = await readMcpConfig({ path: file, layout: 'standard', project: root })
      for (const server of read?.servers ?? []) {
        servers.push({ name: server.name, target: targetOf(server.spec) })
      }
      if ((read?.servers.length ?? 0) > 0) files.push(p.relative(base, file))
    }
  }
  if (items.length === 0 && servers.length === 0) return null
  const unique = [...new Set(files)]
  return {
    servers,
    items,
    files: unique,
    digest: sha([servers, await filesDigest(base, unique, platform)]),
  }
}

/**
 * 读取 `cwd` 所在项目为指定 harness 声明的（除 MCP 服务器外的）项目级设置；无声明时返回 null。
 * 传入 `home` 用于排除用户全局目录（如 `~/.claude/skills`、`~/.agents/skills`）被误判为项目配置。
 */
export async function folderSettings(
  harness: HarnessId,
  cwd: string,
  platform: Platform,
  home?: string,
  codex: CodexDiscovery = CODEX_DISCOVERY,
): Promise<FolderSettings | null> {
  switch (harness) {
    case 'codex':
      return codexSettings(cwd, platform, codex)
    case 'opencode':
    case 'kilo':
    case 'deveco':
      return openCodeSettings(harness, cwd, platform, home)
    case 'qwen':
      return qwenSettings(cwd, platform)
    case 'kiro':
      return kiroSettings(cwd, platform)
    default:
      return null
  }
}

/**
 * Kiro CLI's trust in a folder: untrusted, it asks about every command with no lasting answer and
 * loads none of the folder's config. So it is asked about in every folder, with what trust would
 * load: the hooks, agents and settings under `.kiro` from the repository's root down to `cwd`. Its
 * MCP servers are answered for on their own.
 */
async function kiroSettings(cwd: string, platform: Platform): Promise<FolderSettings> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const items: DeclaredItem[] = []
  const files: string[] = []
  for (const root of await projectRoots(cwd, platform)) {
    for (const [folder, kind] of [
      ['hooks', 'hook'],
      ['agents', 'setting'],
      ['settings', 'setting'],
    ] as const) {
      const from = p.join(root, '.kiro', folder)
      const servers = p.relative(base, p.join(root, '.kiro', 'settings', 'mcp.json'))
      for (const file of await filesUnder(from, base, platform)) {
        if (file === servers) continue
        items.push({ kind, target: clip(file) })
        files.push(file)
      }
    }
  }
  const unique = [...new Set(files)]
  return {
    harness: 'kiro',
    items,
    files: unique,
    digest: sha(await filesDigest(base, unique, platform)),
    folderTrust: true,
  }
}

/**
 * The instruction files Codex loads for `roots`, relative to `base`: in each folder the first of
 * the names that is a file or a link to one, unless it is blank.
 */
async function codexInstructionFiles(
  roots: readonly string[],
  base: string,
  names: readonly string[],
  platform: Platform,
): Promise<string[]> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const files: string[] = []
  for (const root of roots) {
    for (const name of names) {
      const file = p.join(root, name)
      const info = await stat(file).catch(() => null)
      if (!info?.isFile()) continue
      const text = info.size > MAX_FILE_BYTES ? null : await readText(file, true)
      if (text === null || text.trim() !== '') files.push(p.relative(base, file))
      break
    }
  }
  return files
}

/**
 * What a trusted `.codex` folder loads that `codexSettings` does not list on its own: a
 * `config.toml` that is a link or too large to read, files deeper down, and for a linked worktree
 * the hooks of its main checkout, which Codex runs in place of the worktree's.
 */
async function codexUnlisted(
  roots: readonly string[],
  base: string,
  platform: Platform,
): Promise<{ items: DeclaredItem[]; files: string[]; parts: unknown[] }> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const items: DeclaredItem[] = []
  const files: string[] = []
  const parts: unknown[] = []
  const add = (file: string, kind: DeclaredItem['kind'], content: unknown): void => {
    const relative = p.relative(base, file)
    items.push({ kind, target: clip(relative) })
    files.push(relative)
    parts.push([relative, content])
  }
  const git = (await projectRoots(base, platform))[0]!
  const main = await mainCheckout(git, platform)
  for (const root of roots) {
    const folder = p.join(root, '.codex')
    if (!(await stat(folder).catch(() => null))?.isDirectory()) continue
    const config = p.join(folder, 'config.toml')
    const info = await lstat(config).catch(() => null)
    if (info && (!info.isFile() || info.size > MAX_FILE_BYTES)) {
      add(config, 'setting', [sha(await readText(config, true)), info.size, info.mtimeMs])
    }
    for (const file of await filesUnder(folder, base, platform, CODEX_SCAN_MAX_DEPTH)) {
      const full = p.join(base, file)
      if (full !== config) add(full, 'setting', sha(await readText(full, true)))
    }
    const inside = p.relative(git, root)
    if (!main || inside.startsWith('..') || p.isAbsolute(inside)) continue
    const hooks = p.join(main, inside, '.codex', 'hooks.json')
    const hooksText = await readText(hooks, true)
    if (hooksText !== null) add(hooks, 'hook', sha(hooksText))
    const mainConfig = p.join(main, inside, '.codex', 'config.toml')
    const mainText = await readText(mainConfig, true)
    if (mainText === null) continue
    let declares = true
    try {
      declares = Object.hasOwn(parseToml(mainText) as Record<string, unknown>, 'hooks')
    } catch {
      // One that does not read is asked about.
    }
    if (declares) add(mainConfig, 'hook', sha(mainText))
  }
  return { items, files, parts }
}

/**
 * Codex's project layer: `.codex/config.toml` from the project's root down to `cwd`, its keys
 * besides `mcp_servers` and the variables `shell_environment_policy` sets, every other file under
 * `.codex`, such as exec-policy rules, and the instruction files such as `AGENTS.md`. Codex loads
 * all of it only in a folder not marked untrusted. Like Codex's own trust, an answer covers the
 * folder's instructions whatever they say later, so they are no part of the digest; anything under
 * `.codex` that comes along asks again.
 */
async function codexSettings(
  cwd: string,
  platform: Platform,
  discovery: CodexDiscovery,
): Promise<FolderSettings | null> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const items: DeclaredItem[] = []
  const files: string[] = []
  const parts: unknown[] = []
  const roots = await projectRoots(cwd, platform, discovery.markers)
  const instructions = await codexInstructionFiles(roots, base, discovery.instructions, platform)
  const instructionItems = instructions.map((file): DeclaredItem => ({
    kind: 'setting',
    target: clip(file),
  }))
  for (const root of roots) {
    const folder = p.join(root, '.codex')
    const config = p.join(folder, 'config.toml')
    const text = await readText(config)
    if (text !== null) {
      let data: Record<string, unknown> = {}
      let readable = true
      try {
        const parsed: unknown = parseToml(text)
        if (isRecord(parsed)) data = parsed
      } catch {
        readable = false
      }
      const rest = Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'mcp_servers'))
      const keys = Object.keys(rest)
      if (!readable || keys.length > 0) files.push(p.relative(base, config) || config)
      if (!readable) items.push({ kind: 'setting', target: p.relative(base, config) })
      for (const key of keys) {
        const value = rest[key]
        if (key === 'shell_environment_policy' && isRecord(value) && isRecord(value.set)) {
          for (const name of Object.keys(value.set)) items.push({ kind: 'env', target: clip(name) })
        }
        items.push({ kind: 'setting', target: clip(key) })
      }
      parts.push([p.relative(base, config), readable ? rest : sha(text)])
    }
    const other = (await filesUnder(folder, base, platform)).filter(
      (file) => p.basename(file) !== 'config.toml' || p.dirname(file) !== p.relative(base, folder),
    )
    for (const file of other) {
      items.push({ kind: file.includes('rules') ? 'command' : 'setting', target: clip(file) })
      files.push(file)
    }
    parts.push(await filesDigest(base, other, platform))
  }
  if (items.length === 0) {
    if (instructions.length === 0) return null
    const unlisted = await codexUnlisted(roots, base, platform)
    if (unlisted.items.length === 0) {
      return {
        harness: 'codex',
        items: instructionItems,
        files: instructions,
        digest: sha('codex-instructions'),
        instructionsOnly: true,
      }
    }
    items.push(...unlisted.items)
    files.push(...unlisted.files)
    parts.push(unlisted.parts)
  }
  return {
    harness: 'codex',
    items: [...instructionItems, ...items],
    files: [...new Set([...instructions, ...files])],
    digest: sha(parts),
  }
}

/**
 * Where OpenCode, Kilo Code, which reads OpenCode's files too, and DevEco Code keep a project's
 * config. `holdsSkills` says whether turning the project's config off turns its skills off too.
 */
const OPENCODE_FAMILY = {
  opencode: {
    configs: ['opencode.json', 'opencode.jsonc'],
    folders: ['.opencode'],
    holdsSkills: true,
  },
  kilo: {
    configs: ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc'],
    folders: ['.kilo', '.opencode'],
    holdsSkills: true,
  },
  // Its skills load whatever DEVECO_DISABLE_PROJECT_CONFIG says (0.3.1), so asking about them
  // would promise a hold Kettu does not have.
  deveco: {
    configs: ['deveco.json', 'deveco.jsonc'],
    folders: ['.deveco'],
    holdsSkills: false,
  },
} as const
/** The names a dotenv file sets, never their values. */
function dotenvNames(text: string): string[] {
  const names: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]/.exec(line)
    if (match) names.push(match[1]!)
  }
  return names
}

/**
 * Qwen Code's project config, which it loads only in a folder it trusts: `.env` and `.qwen/.env`
 * from the repository's root down to `cwd`, with the variables named, and `.qwen/settings.json`
 * with its `env` named, besides the servers Kettu runs, and the other files under `.qwen`.
 */
async function qwenSettings(cwd: string, platform: Platform): Promise<FolderSettings | null> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const items: DeclaredItem[] = []
  const files: string[] = []
  const parts: unknown[] = []
  for (const root of await projectRoots(cwd, platform)) {
    for (const file of [p.join(root, '.env'), p.join(root, '.qwen', '.env')]) {
      const text = await readText(file)
      if (text === null) continue
      const relative = p.relative(base, file)
      files.push(relative)
      for (const name of dotenvNames(text)) items.push({ kind: 'env', target: clip(name) })
      parts.push([relative, sha(text)])
    }
    const config = p.join(root, '.qwen', 'settings.json')
    const text = await readText(config)
    if (text !== null) {
      const parsed: unknown = parseJsonc(text, [], { allowTrailingComma: true })
      const data = isRecord(parsed) ? parsed : {}
      const rest = Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'mcpServers'))
      if (Object.keys(rest).length > 0 || !isRecord(parsed)) {
        files.push(p.relative(base, config))
        if (!isRecord(parsed)) items.push({ kind: 'setting', target: p.relative(base, config) })
        for (const [key, value] of Object.entries(rest)) {
          if (key === 'env' && isRecord(value)) {
            for (const name of Object.keys(value)) items.push({ kind: 'env', target: clip(name) })
          } else items.push({ kind: 'setting', target: clip(key) })
        }
        parts.push([p.relative(base, config), isRecord(parsed) ? rest : sha(text)])
      }
    }
    const folder = p.join(root, '.qwen')
    const under = (await filesUnder(folder, base, platform)).filter(
      (file) =>
        !['settings.json', '.env'].includes(p.basename(file)) ||
        p.dirname(file) !== p.relative(base, folder),
    )
    for (const file of under) {
      items.push({ kind: 'setting', target: clip(file) })
      files.push(file)
    }
    parts.push(await filesDigest(base, under, platform))
  }
  if (items.length === 0) return null
  return { harness: 'qwen', items, files: [...new Set(files)], digest: sha(parts) }
}

const OPENCODE_CODE_FOLDERS = new Set(['plugin', 'plugins', 'tool', 'tools'])
/** OpenCode / Kilo 会在配置目录下扫描单复数两种技能目录。 */
const OPENCODE_SKILL_FOLDERS = new Set(['skill', 'skills'])
/** OpenCode / Kilo 同步扫描的跨工具项目级技能兼容目录（在关闭项目配置时会被一并屏蔽）。 */
const OPENCODE_COMPAT_SKILL_ROOTS = [
  ['.claude', 'skills'],
  ['.agents', 'skills'],
] as const

/**
 * OpenCode 与 Kilo Code 的项目级配置与技能扫描：
 * - `opencode.json[c]` 与 `.opencode`（Kilo 额外含 `kilo.json[c]` 与 `.kilo`）；
 * - `.opencode/skill(s)`（Kilo 含 `.kilo/skill(s)`）以及兼容目录 `.claude/skills`、`.agents/skills`，
 *   因为 `OPENCODE_DISABLE_PROJECT_CONFIG=1` / `KILO_DISABLE_PROJECT_CONFIG=1` 会将上述项目级技能一并禁用。
 */
async function openCodeSettings(
  harness: keyof typeof OPENCODE_FAMILY,
  cwd: string,
  platform: Platform,
  home = homedir(),
): Promise<FolderSettings | null> {
  const { configs: names, folders, holdsSkills } = OPENCODE_FAMILY[harness]
  const isConfig = (file: string): boolean => (names as readonly string[]).includes(file)
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.resolve(cwd)
  const globalCompatRoots = home
    ? OPENCODE_COMPAT_SKILL_ROOTS.map((parts) => p.join(home, ...parts))
    : []
  const items: DeclaredItem[] = []
  const files: string[] = []
  const parts: unknown[] = []
  const seenSkills = new Set<string>()
  let remainingSkills = MAX_LISTED

  const collectSkillRoot = async (skillDir: string): Promise<void> => {
    if (!holdsSkills || remainingSkills <= 0) return
    const found = (await skillFilesUnder(skillDir, base, platform, remainingSkills)).filter(
      (file) => !seenSkills.has(file),
    )
    if (found.length === 0) return
    remainingSkills -= found.length
    for (const file of found) {
      seenSkills.add(file)
      items.push({ kind: 'setting', target: clip(file) })
      files.push(file)
    }
    parts.push(await filesDigest(base, found, platform, true))
  }

  // The servers of `cwd`'s own files are asked about one by one; DevEco Code also starts those of
  // the folders above it, which the card lists here.
  const listsServers = (root: string): boolean => harness === 'deveco' && root !== base
  for (const root of await projectRoots(cwd, platform)) {
    const configs = [
      ...names.map((name) => p.join(root, name)),
      ...folders.flatMap((folder) => names.map((name) => p.join(root, folder, name))),
    ]
    for (const config of configs) {
      const text = await readText(config)
      if (text === null) continue
      const relative = p.relative(base, config)
      const parsed: unknown = parseJsonc(text, [], { allowTrailingComma: true })
      const data = isRecord(parsed) ? parsed : {}
      const rest = Object.fromEntries(
        Object.entries(data).filter(
          ([key]) => key !== '$schema' && (key !== 'mcp' || listsServers(root)),
        ),
      )
      if (Object.keys(rest).length === 0 && isRecord(parsed)) continue
      files.push(relative)
      if (!isRecord(parsed)) items.push({ kind: 'setting', target: relative })
      items.push(...openCodeItems(rest))
      parts.push([relative, isRecord(parsed) ? rest : sha(text)])
    }
    for (const name of folders) {
      const folder = p.join(root, name)
      const under = (await filesUnder(folder, base, platform, 2, OPENCODE_SKILL_FOLDERS)).filter(
        (file) => !isConfig(p.basename(file)),
      )
      for (const file of under) {
        const top = p.relative(folder, p.join(base, file)).split(p.sep)[0] ?? ''
        items.push({
          kind: OPENCODE_CODE_FOLDERS.has(top) ? 'plugin' : 'setting',
          target: clip(file),
        })
        files.push(file)
      }
      parts.push(await filesDigest(base, under, platform))
      for (const skillFolder of OPENCODE_SKILL_FOLDERS) {
        await collectSkillRoot(p.join(folder, skillFolder))
      }
    }
    for (let i = 0; i < OPENCODE_COMPAT_SKILL_ROOTS.length; i++) {
      const compatDir = p.join(root, ...OPENCODE_COMPAT_SKILL_ROOTS[i]!)
      const globalDir = globalCompatRoots[i]
      // 跳过用户全局目录（如在 $HOME 下打开会话时避免误扫 ~/.claude/skills 与 ~/.agents/skills）。
      if (globalDir && (await sameFolder(compatDir, globalDir, platform))) continue
      await collectSkillRoot(compatDir)
    }
  }
  if (items.length === 0) return null
  return { harness, items, files: [...new Set(files)], digest: sha(parts) }
}

function openCodeItems(config: Record<string, unknown>): DeclaredItem[] {
  const items: DeclaredItem[] = []
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.flatMap((item) => (typeof item === 'string' ? [item] : []))
      : typeof value === 'string'
        ? [value]
        : []
  const commands = (value: unknown, label: string): void => {
    for (const [name, entry] of Object.entries(isRecord(value) ? value : {})) {
      const command = isRecord(entry) ? strings(entry.command).join(' ') : ''
      items.push({
        kind: 'command',
        target: clip(`${label} ${name}${command ? `: ${command}` : ''}`),
      })
    }
  }
  for (const [key, value] of Object.entries(config)) {
    switch (key) {
      case 'plugin':
        for (const plugin of strings(value)) items.push({ kind: 'plugin', target: clip(plugin) })
        break
      case 'provider':
        for (const [id, provider] of Object.entries(isRecord(value) ? value : {})) {
          const options = isRecord(provider) && isRecord(provider.options) ? provider.options : {}
          const url = typeof options.baseURL === 'string' ? options.baseURL : null
          items.push(
            url
              ? { kind: 'provider', target: clip(url) }
              : { kind: 'setting', target: `provider.${id}` },
          )
          if (isRecord(provider) && isRecord(provider.env)) {
            for (const name of Object.keys(provider.env)) items.push({ kind: 'env', target: name })
          }
        }
        break
      case 'shell':
        items.push({ kind: 'command', target: clip(strings(value).join(' ') || key) })
        break
      case 'formatter':
        commands(value, 'formatter')
        break
      case 'lsp':
        commands(value, 'lsp')
        break
      case 'mcp':
        for (const [name, server] of Object.entries(isRecord(value) ? value : {})) {
          const url = isRecord(server) && typeof server.url === 'string' ? server.url : null
          if (url)
            items.push({ kind: 'provider', target: clip(`mcp ${name}: ${url.split(/[?#]/)[0]}`) })
          else commands({ [name]: server }, 'mcp')
        }
        break
      case 'instructions':
        for (const item of strings(value)) {
          items.push({ kind: /^https?:/.test(item) ? 'provider' : 'setting', target: clip(item) })
        }
        break
      default:
        items.push({ kind: 'setting', target: clip(key) })
    }
  }
  return items
}

/** What a folder's own files declare, as the host reads it for a session's agent. */
export interface FolderDeclared {
  /** The servers of every harness's project files, which Kettu runs once allowed. */
  servers: FolderServer[]
  /** The agent's harness's other project settings, where Kettu holds them behind a switch. */
  settings: FolderSettings | null
  /** The names of the servers the agent's harness itself would start from those files. */
  harnessServers: string[]
  /** The digests of those servers, by content, whatever name another file gives one. */
  harnessDigests: string[]
  /**
   * Whether the harness turns those servers off one by one when it loads the folder. One that
   * cannot loads the folder only once every one of them may start, and then runs them itself, so
   * Kettu hands it none of them.
   */
  turnsOff: boolean
  /** Whether the harness loads the folder by the user's own trust in it, with nothing to ask. */
  ownTrust?: boolean
  /** What the harness runs of the folder's that nothing holds back, which the card only names. */
  notice?: FolderNotice | null
}

/**
 * What a session's attach hands on of what its folder declares: the servers nobody answered for
 * and the harness's settings when nobody answered for them, both asked about; the servers Kettu
 * runs for the session; whether the harness may load the folder; and the servers it then runs
 * itself. Nothing applies before the user allowed it.
 */
export function folderHandOff(
  declared: FolderDeclared,
  allowed: (server: FolderServer) => boolean | null,
  settingsAllowed: boolean | null,
): {
  unanswered: FolderServer[]
  askSettings: FolderSettings | null
  skippedServers: FolderServer[]
  skippedSettings: FolderSettings | null
  servers: FolderServer[]
  trusted: boolean
  selfRun: string[]
} {
  const unanswered = declared.servers.filter((server) => allowed(server) === null)
  const askSettings = declared.settings && settingsAllowed === null ? declared.settings : null
  const skippedServers = declared.servers.filter((server) => allowed(server) === false)
  const skippedSettings = declared.settings && settingsAllowed === false ? declared.settings : null
  const own = declared.servers.filter((server) => declared.harnessDigests.includes(server.digest))
  const started = declared.servers.filter((server) => allowed(server) === true)
  const trusted =
    declared.ownTrust === true ||
    (declared.settings !== null &&
      settingsAllowed === true &&
      (declared.turnsOff || own.every((server) => started.includes(server))))
  return {
    unanswered,
    askSettings,
    skippedServers,
    skippedSettings,
    // A harness that loads the folder and cannot turn its servers off runs them itself.
    servers:
      trusted && !declared.turnsOff ? started.filter((server) => !own.includes(server)) : started,
    trusted,
    selfRun: declared.turnsOff ? [] : own.map((server) => server.name),
  }
}
