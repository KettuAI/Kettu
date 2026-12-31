// The Marketplace: the MCP servers its catalog lists, and the ones Kettu keeps on the host and hands
// to agents when their sessions start. Keys never travel in these shapes; clients only learn that one
// is set.

import type { AgentId } from './agents'
import type { KettuBuiltinGroup } from './kettu-builtin'
import type { McpConfigSource } from './mcp-discovery'
import type { McpProjects } from './mcp-insight'
export { mcpFingerprint } from './mcp-fingerprint'

/** A header or environment variable: a fixed value, or one the user fills in when installing. */
export type McpValue =
  | { name: string; value: string }
  | {
      name: string
      input: true
      // A secret shows as a password and never comes back; both kinds live in the key store.
      secret: boolean
      required: boolean
      description?: string
      // Sent before the value, such as `Bearer ` for a header that wants a bearer token.
      prefix?: string
      // From an MCP bundle's manifest: the label, the kind of value and its default and bounds.
      title?: string
      kind?: 'string' | 'number' | 'boolean' | 'directory' | 'file'
      default?: string
      min?: number
      max?: number
    }

/** How an agent reaches a server: a URL, or a program it starts and talks to over stdio. */
export type McpSpec =
  | {
      type: 'http'
      transport: 'streamable-http' | 'sse'
      url: string
      headers: McpValue[]
      // Signs in with OAuth: Kettu keeps the tokens and agents reach the server through its proxy.
      oauth?: McpOAuth
    }
  | {
      type: 'stdio'
      command: string
      args: string[]
      env: McpValue[]
      // Runs on the host's own Node.js, resolved when a session starts, so no app path is stored.
      runtime?: 'node'
    }

/** How Kettu signs in to a remote server with OAuth. */
export interface McpOAuth {
  // The device flow of an app Kettu registered with the service, for one that registers no
  // clients (GitHub); otherwise the browser flow with dynamic client registration.
  flow: 'browser' | 'device'
}

/** Where a server Kettu keeps stands with its sign-in, by server id. */
export type MarketConnection =
  | { state: 'connected'; account: string | null }
  | { state: 'disconnected' } // never connected, or disconnected by the user
  | { state: 'needs-reconnect'; reason: string } // the token expired and could not be renewed
  | { state: 'error'; message: string }
export type MarketConnections = Record<string, MarketConnection>

/** What Connect starts: a page to open in the browser, or a code to enter at the service. */
export type ConnectStart =
  | {
      loginId: string
      kind: 'browser'
      url: string
      /** Timestamp (ms) when the loopback callback listener expires. */
      expiresAt?: number
      /** Whether the host opened its local browser when `openOnHost: true` was passed. */
      openedOnHost?: boolean
    }
  | {
      loginId: string
      kind: 'device'
      userCode: string
      verificationUri: string
      expiresAt: number
    }
  // The server answered without a sign-in: it is connected already, and agents reach it directly.
  | { loginId: string; kind: 'open' }

/** A server Kettu keeps, stored in the host settings' `marketplace.mcp`. */
export interface MarketServer {
  id: string // the registry's name, such as io.github.github/github-mcp-server, or manual:<uuid>
  name: string // what agents call it: lowercase letters, digits, - and _, unique among Kettu's
  title: string
  // kettu: the Kettu Marketplace, by id kettu:<listing>; plugin: a plugin's, by id
  // plugin:<plugin>:<name>, removed with it
  source: 'registry' | 'manual' | 'kettu' | 'plugin'
  version: string | null // the registry's or the listing's version; null when added by hand
  spec: McpSpec
  agents: 'all' | AgentId[] // the agents that get it; 'all' takes in agents added later
  importedFrom?: McpConfigSource[]
  importedWith?: McpConfigSource
  on: boolean
  // How Kettu runs it; absent means each default of McpRun.
  run?: McpRun
  // Tools the router leaves out of its lists and refuses, for every agent, by name.
  toolsOff?: string[]
  // Which projects' sessions get it; absent means every project.
  projects?: McpProjects
  // Whether terminal/app takeovers also expose this server; absent or true follows takeover state.
  terminal?: boolean
}

/**
 * How Kettu runs a server for sessions. `mode` is where a command's process is shared: one per
 * session (the default), one per folder, one for every session, or none, handing the server to
 * each agent to run as it did before Kettu ran servers. A remote server only takes `startSeconds`;
 * the rest are for commands.
 */
export interface McpRun {
  mode?: McpRunMode
  idleMinutes?: number // how long an unused process lives, 10 by default
  startSeconds?: number // how long a process or server has to answer initialize, 30 by default
}
export type McpRunMode = 'session' | 'folder' | 'all' | 'agent'

export const MCP_RUN_MODES: readonly McpRunMode[] = ['session', 'folder', 'all', 'agent']
export const MCP_RUN_DEFAULTS = { mode: 'session', idleMinutes: 10, startSeconds: 30 } as const
export const MCP_RUN_LIMITS = {
  idleMinutes: { min: 1, max: 24 * 60 },
  startSeconds: { min: 5, max: 600 },
} as const

/** A server's run settings with each default filled in. */
export function runOf(
  server: Pick<MarketServer, 'run'> & Partial<Pick<MarketServer, 'spec'>>,
): Required<McpRun> {
  return {
    mode: server.run?.mode ?? MCP_RUN_DEFAULTS.mode,
    idleMinutes: server.run?.idleMinutes ?? MCP_RUN_DEFAULTS.idleMinutes,
    startSeconds:
      server.run?.startSeconds ??
      (server.spec?.type === 'http' ? 60 : MCP_RUN_DEFAULTS.startSeconds),
  }
}

/** One server in the catalog, with the spec Kettu would install: its remote first, else a package. */
export interface CatalogServer {
  id: string // the registry's name
  title: string
  publisher: string
  official: boolean // published by the maker of the service, per the app's own list
  description: string
  version: string
  updated: string | null // ISO date the registry last changed it
  repository: string | null // https URL
  website: string | null // https URL
  brand: string | null // a mark the app ships for this server, from the featured list
  keywords?: readonly string[] // curated search aliases (e.g. localized names or romanizations)
  spec: McpSpec
}

/** A group of the catalog; its title comes from the app's copy by id. */
export interface CatalogSection {
  id: string // featured, development, cloud, data, search, productivity, design
  items: CatalogServer[]
}

/** How long the host keeps each list before it reads it again, in ms. */
export const MARKET_KEPT_MS = {
  catalog: 24 * 60 * 60_000,
  skills: 24 * 60 * 60_000,
} as const

/**
 * Figma's hosted MCP restricts OAuth dynamic client registration to a server-side client
 * allowlist, so the curated Figma entry connects to Figma Desktop's local MCP server instead.
 */
export const FIGMA_MCP_ID = 'com.figma.mcp/mcp'
export const FIGMA_REMOTE_MCP_URL = 'https://mcp.figma.com/mcp'
export const FIGMA_LOCAL_MCP_URL = 'http://127.0.0.1:3845/mcp'

/**
 * Exa's bare `/mcp` endpoint runs in anonymous keyless mode and answers HTTP 200 instead of an
 * OAuth challenge; `?login` is Exa's documented OAuth entrypoint that answers HTTP 401 with
 * `WWW-Authenticate` so browser OAuth launches.
 */
export const EXA_MCP_ID = 'ai.exa/exa'
export const EXA_KEYLESS_MCP_URL = 'https://mcp.exa.ai/mcp'
export const EXA_OAUTH_MCP_URL = 'https://mcp.exa.ai/mcp?login'

export interface MarketCatalog {
  sections: CatalogSection[]
  fetchedAt: number | null // ms since the epoch the registry last answered; null when it never has
  error: string | null // why the last read failed; the sections then come from the cache
  stale?: boolean // a `cached` answer older than MARKET_KEPT_MS; a read without `cached` renews it
}

export interface MarketSearch {
  query: string
  items: CatalogServer[]
  error: string | null
}

/** Which of each server's inputs have a value in the key store, by server id. */
export type MarketKeyState = Record<string, string[]>

/** What a client sends to fill or clear a server's inputs; null clears one. */
export interface MarketKeysPatch {
  serverId: string
  values: Record<string, string | null>
}

/** The inputs a spec asks for, in order. */
export function specInputs(spec: McpSpec): Extract<McpValue, { input: true }>[] {
  const values = spec.type === 'http' ? spec.headers : spec.env
  return values.filter((v): v is Extract<McpValue, { input: true }> => 'input' in v)
}

/** The command line or URL a spec runs, without any value the user filled in. */
export function specRuns(spec: McpSpec): string {
  return spec.type === 'http' ? spec.url : [spec.command, ...spec.args].join(' ')
}

/** Whether a server goes to an agent. */
export function serverFor(server: MarketServer, agentId: AgentId): boolean {
  return server.on && (server.agents === 'all' || server.agents.includes(agentId))
}

export const MARKET_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/

const VENDOR_HOSTS = new Set(['github', 'gitlab'])
const VENDOR_NOISE = new Set(['mcp', 'mcp-server', 'www'])

function cleanServerSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
}

function stripMcpWords(slug: string): string {
  return cleanServerSlug(slug.replace(/^mcp[-_]?(?:server)?[-_]?|[-_]?mcp(?:[-_]?server)?$/gi, ''))
}

/** Derives a handle from the reverse-DNS or GitHub/GitLab namespace before `/` in a registry id. */
function vendorHandle(namespace: string): string {
  const raw = namespace
    .split('.')
    .map((part) => cleanServerSlug(part))
    .filter(Boolean)
  if (raw.length === 0) return ''
  let parts = raw
  if (parts.length >= 3 && VENDOR_HOSTS.has(parts[1]!)) {
    parts = parts.slice(2)
  } else if (parts.length >= 2) {
    parts = parts.slice(1)
  }
  const meaningful = parts.filter((part) => !VENDOR_NOISE.has(part))
  const chosen = meaningful.length > 0 ? meaningful : parts
  return stripMcpWords(chosen.join('-'))
}

/**
 * The name agents call a registry server by: the last part of its registry name, without the
 * words every server has. When that segment is generic (such as `<vendor>/mcp`), falls back to
 * `fallback` (the listing title) or the vendor namespace before `/`, made unique among Kettu's
 * and never `kettu`, Kettu's own server's.
 */
export function serverName(id: string, kept: readonly MarketServer[], fallback?: string): string {
  const slash = id.lastIndexOf('/')
  const namespace = slash > 0 ? id.slice(0, slash) : ''
  const last = slash >= 0 ? id.slice(slash + 1) : id
  const short = stripMcpWords(cleanServerSlug(last))
  const fromFallback = !short && fallback ? stripMcpWords(cleanServerSlug(fallback)) : ''
  const fromVendor = !short && !fromFallback && namespace ? vendorHandle(namespace) : ''
  const base = (short || fromFallback || fromVendor || cleanServerSlug(last)).slice(0, 40)
  return uniqueName(MARKET_NAME.test(base) ? base : 'server', kept)
}

/** `base`, or `base-2`, `base-3`… when another server Kettu keeps or Kettu itself has it. */
function uniqueName(base: string, kept: readonly MarketServer[]): string {
  const taken = new Set(kept.map((s) => s.name))
  taken.add('kettu')
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const name = `${base}-${n}`
    if (!taken.has(name)) return name
  }
}

/** A skill Kettu keeps, stored in the host settings' `marketplace.skills`; its files live on the host. */
export interface MarketSkill {
  // <owner>/<repo>:<name> from the catalog, github:<owner>/<repo>/<path>, local:<uuid>,
  // kettu:<listing>, or plugin:<plugin>:<name> for a plugin's, removed with it
  id: string
  // What its folder and the agents call it: its SKILL.md's name when that is a valid one
  name: string
  // The name its SKILL.md gives when that could not be `name` itself, shown in its place
  displayName?: string
  description: string
  source: 'catalog' | 'github' | 'local' | 'kettu' | 'plugin'
  // The repository URL, the folder it was copied from, @<publisher>/<slug>, or the plugin's name
  origin: string
  version: string | null // the commit or the listing's version it was copied at; null for a folder
  agents: 'all' | AgentId[]
  on: boolean
  projects?: McpProjects // the projects whose sessions get it; absent means every project
  // The copy a sync with its local source wrote, set by the host alone: what its folder on the
  // host is named after. Absent until the first sync.
  copy?: string
}

/** A skill read again from its source, going to the agents and projects the kept one goes to. */
export function servedAs(
  fresh: MarketSkill,
  kept: Pick<MarketSkill, 'agents' | 'on' | 'projects'>,
): MarketSkill {
  const next = { ...fresh, agents: kept.agents, on: kept.on }
  if (kept.projects) next.projects = kept.projects
  else delete next.projects
  return next
}

/** What `MarketSkill.copy` is: the start of the source's digest and a random end. */
export const SKILL_COPY = /^[0-9a-f]{16}$/

/** Per-skill usage timestamps kept by the host for the Installed › Skills view. */
export interface SkillUsageEntry {
  /** Epoch ms when an agent last loaded or invoked this skill; null when never observed. */
  lastUsedAt: number | null
  /** Epoch ms when Kettu first saw this skill installed. */
  firstSeenAt: number
  /** Epoch ms when the skill was last turned off; null while enabled. */
  disabledAt: number | null
}

/** Snapshot of tracked skill usage returned by the host. */
export interface SkillUsageSnapshot {
  /** Epoch ms when usage tracking began on this host. */
  trackedSince: number
  /** Usage records keyed by `MarketSkill.id`. */
  usage: Record<string, SkillUsageEntry>
}

/** A recent Skill update kept on the host for the 7-day history and Roll back. */
export interface SkillRecentUpdate {
  id: string
  name: string
  fromVersion: string | null
  toVersion: string | null
  updatedAt: number
  automatic?: boolean
}

/** Combined skill usage and recent 7-day rollbackable updates returned by `market.skillUsage`. */
export interface MarketSkillUsageResult extends SkillUsageSnapshot {
  recentUpdates: SkillRecentUpdate[]
}

/**
 * How far a catalog repository's publisher is vouched for: the maker of the agent, an organization
 * whose domain GitHub verified, or neither.
 */
export type SkillTrust = 'official' | 'verified' | 'community'

/** 技能目录的场景分类，与桌面端和移动端发现页保持统一。 */
export const SKILL_CATEGORIES = [
  'documents',
  'frontend',
  'backend',
  'development',
  'security',
  'design',
  'research',
  'automation',
  'cloud',
] as const
export type SkillCategory = (typeof SKILL_CATEGORIES)[number]

/** The `reason` in the data of the error an install the user cancelled fails with. */
export const ADD_CANCELLED = 'add_cancelled'

/** A skill the catalog lists, from a repository the app knows. */
export interface CatalogSkill {
  id: string // <owner>/<repo>:<name>
  name: string
  description: string
  publisher: string
  official: boolean
  trust?: SkillTrust // absent from older hosts, whose catalog is Anthropic's alone
  /** 技能所属场景分类，便于前端按场景而不是按仓库刷屏分组。 */
  category?: SkillCategory
  repository: string // https URL
  path: string // the skill's folder in the repository
  version: string | null // the commit the catalog was read at
  // Its SKILL.md's own words, an SPDX id read from a license file, or the name of a file that
  // holds terms Kettu does not know; null when nothing says. Absent from older hosts.
  license?: string | null
  allowedTools?: string[] // its `allowed-tools`, used without asking; absent from older hosts
  blocked?: string // why the host cannot install it, in the user's language; absent when it can
  size?: SkillSize // only of one the host reads file by file, which may be large
}

/** How much a skill's folder holds. */
export interface SkillSize {
  files: number
  bytes: number
}

/** From this size on, a skill's page says how large it is before it is installed. */
export const LARGE_SKILL_BYTES = 50 * 1024 * 1024

/** A repository of the skills catalog, as the host last read it. */
export interface SkillRepository {
  id: string // <owner>/<repo>
  publisher: string
  trust: SkillTrust
  /** 该仓库下技能的默认场景分类。 */
  category?: SkillCategory
  url: string // https URL
  read: boolean // whether the host has a copy; a `cached` answer reads none it lacks
  error: string | null // why the last read failed; the skills then come from the copy before
  stale?: boolean // as MarketCatalog's, for this repository's copy
  retryAt?: number // when GitHub's limit, which refused the last read, resets
}

/** One repository of the catalog, read on its own. */
export interface MarketSkillRepository {
  repository: SkillRepository
  skills: CatalogSkill[]
}

// GitHub's own rules for an account's name, and the characters a repository's name may hold.
const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/
// A skill's name as the Agent Skills specification has it.
export const SKILL_NAME = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/
const SKILL_NAME_CHARS = 64
// Windows keeps these names for devices, so no folder can have one there.
const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/

/** The longest name from a SKILL.md that is kept to show. */
export const MAX_SKILL_DISPLAY_NAME = 120

export type SkillNameProblem = 'empty' | 'length' | 'characters' | 'reserved'

/** Why a text cannot be the name Kettu gives a skill, which names its folder too; null when it can. */
export function skillNameProblem(text: string): SkillNameProblem | null {
  if (text === '') return 'empty'
  if (text.length > SKILL_NAME_CHARS) return 'length'
  if (!SKILL_NAME.test(text)) return 'characters'
  return DEVICE_NAME.test(text) ? 'reserved' : null
}

export interface ResolvedSkillName {
  /** The name to install the skill under; null when the user has to give one. */
  name: string | null
  /** The SKILL.md's own name when it is not a valid one, else null. */
  displayName: string | null
}

/**
 * The name a skill installs under. A valid name in its SKILL.md stays; for any other its folder's
 * name is taken, or else what the name holds of lowercase letters, digits and hyphens.
 */
export function resolveSkillName(declared: string | undefined, folder: string): ResolvedSkillName {
  const own = declared?.trim() || folder.trim()
  if (SKILL_NAME.test(own)) return { name: own, displayName: null }
  const converted = own
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, SKILL_NAME_CHARS)
    .replace(/-+$/, '')
  // Without line breaks, and without the marks that reorder the text shown around them.
  const shown = own
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
  return {
    name: [folder, converted].find((name) => skillNameProblem(name) === null) ?? null,
    displayName: [...shown].slice(0, MAX_SKILL_DISPLAY_NAME).join('').trim() || null,
  }
}

/** A repository's `<owner>/<repo>`, or null when it could not name one on GitHub. */
export function skillRepositoryId(text: string): { owner: string; repo: string } | null {
  const [owner = '', repo = '', ...rest] = text.split('/')
  if (rest.length > 0 || !GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo)) return null
  return repo === '.' || repo === '..' ? null : { owner, repo }
}

/** A catalog skill's id, `<owner>/<repo>:<name>`, read into its parts; null for anything else. */
export function catalogSkillId(id: string): { repository: string; name: string } | null {
  const colon = id.indexOf(':')
  if (colon < 0) return null
  const repository = id.slice(0, colon)
  const name = id.slice(colon + 1)
  return skillRepositoryId(repository) && SKILL_NAME.test(name) ? { repository, name } : null
}

/**
 * Resolves the GitHub URL used to update an installed GitHub skill.
 * Origins that already carry a ref or subfolder are kept as-is; legacy root-only origins
 * reconstruct their subfolder from `github:<owner>/<repo>/<folder>` ids against `HEAD`.
 */
export function githubSkillUpdateUrl(skill: Pick<MarketSkill, 'id' | 'origin'>): string {
  const origin = skill.origin.trim()
  const parsed = URL.parse(origin)
  if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return origin
  const parts = parsed.pathname.split('/').filter((part) => part !== '')
  if (parts.length !== 2 || !skill.id.startsWith('github:')) return origin
  let owner: string
  let rawRepo: string
  try {
    owner = decodeURIComponent(parts[0]!)
    rawRepo = decodeURIComponent(parts[1]!)
  } catch {
    return origin
  }
  const repo = rawRepo.replace(/\.git$/, '')
  const [idOwner, idRepo, ...folder] = skill.id.slice('github:'.length).split('/')
  if (
    !owner ||
    !repo ||
    !idOwner ||
    !idRepo ||
    idOwner.toLowerCase() !== owner.toLowerCase() ||
    idRepo.toLowerCase() !== repo.toLowerCase() ||
    folder.length === 0 ||
    folder.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'))
  ) {
    return origin
  }
  return `https://github.com/${encodeURIComponent(idOwner)}/${encodeURIComponent(idRepo)}/tree/HEAD/${folder.map(encodeURIComponent).join('/')}`
}

/** Where a skill to add comes from. */
export type SkillSource =
  | { kind: 'catalog'; id: string }
  | { kind: 'github'; url: string } // a repository or one folder in it, on github.com
  | { kind: 'local'; path: string } // a folder on the host with a SKILL.md
  | { kind: 'kettu'; id: string } // a listing of the Kettu Marketplace, at its current version

/** A skill an agent has of its own, read only. */
export interface AgentOwnSkill {
  agentId: AgentId
  name: string
  description: string
  path: string
  enabled: boolean
  plugin: string | null // the plugin it came with, by id
}

/** A skill Kettu ships, handed to every agent that reaches Kettu's own server; never removed. */
export interface BuiltinSkill {
  name: string
  description: string
  /** 是否实际生效（缺省视为 true）；用户单关或所属内置 MCP 能力组关闭时均为 false。 */
  enabled?: boolean
  /** 所属的 Kettu 内置 MCP 能力组，用于界面联动跳转与提示。 */
  group?: KettuBuiltinGroup
  /** 是否因所属内置 MCP 能力组已关闭而联动停用。 */
  disabledByGroup?: boolean
}

/** 技能目录内的单条文件摘要（相对路径与字节数）。 */
export interface SkillFileEntry {
  path: string
  size: number
}

/** 读取已安装、内置或本地技能的 SKILL.md 正文与文件树。 */
export interface SkillFilesResult {
  name: string
  description: string
  skillMd: string
  files: SkillFileEntry[]
  /** 当文件数量或单文件大小达到安全上限时标记为 true。 */
  truncated?: boolean
}

/** 本地目录添加技能前的预检结果，绝不提前落盘。 */
export interface LocalSkillPreview {
  path: string
  /** For a skill in a `.zip`: where it is in the archive, `path` being its unpacked copy. */
  unpackedFrom?: string
  /** The name it installs under; empty with `needsName`. */
  name: string
  /** The name its SKILL.md gives when that cannot be `name`. */
  displayName?: string
  /** No name could be made for it, so the import has to bring one as `newName`. */
  needsName?: boolean
  description: string
  license: string | null
  allowedTools: string[]
  skillMd: string
  files: SkillFileEntry[]
  /** 若托管库已存在同名技能，返回已有条目摘要与 SKILL.md 以供比对。 */
  conflict: {
    id: string
    name: string
    origin: string
    description: string
    skillMd: string
  } | null
}

/** 导入外部 Agent 技能遇到同名时的处理策略。 */
export type ExternalSkillConflictStrategy = 'check' | 'replace' | 'rename'

/** 一键导入外部目录技能到 Kettu 托管库的结果。 */
export type ExternalSkillImportResult =
  | {
      status: 'imported'
      skill: MarketSkill
      /** 当采用 replace 覆盖已有托管技能时返回被替换的旧技能 id。 */
      replacedId?: string
    }
  | {
      status: 'conflict'
      existing: {
        id: string
        name: string
        description: string
        origin: string
        skillMd: string
      }
      incoming: {
        name: string
        description: string
        path: string
        skillMd: string
      }
    }

/** 单条已安装技能的上游更新检测状态。 */
export interface SkillUpdateInfo {
  id: string
  current: string | null
  latest: string | null
  hasUpdate: boolean
  error?: string
}

/** 批量检查托管技能上游更新的返回结果。 */
export interface SkillUpdatesResult {
  updates: Record<string, SkillUpdateInfo>
}

/**
 * How a skill added from a local folder compares with that folder. `problem` says why a changed one
 * cannot be synced as it is now, or why the folder cannot be read.
 */
export interface LocalSkillSource {
  state: 'same' | 'changed' | 'missing' | 'unreadable'
  problem?: string
}

/** By skill id; a skill with no local folder to compare with is left out. */
export interface LocalSkillSourcesResult {
  sources: Record<string, LocalSkillSource>
}

/** A skill to sync, with the digest of the content the user confirmed when it asked first. */
export interface LocalSkillSyncItem {
  id: string
  confirmed?: string
}

/** What came of syncing one skill; the kept copy is as it was unless it is `synced`. */
export type LocalSkillSyncResult =
  | { id: string; status: 'synced' }
  | { id: string; status: 'same' }
  /** Its source lets agents use tools without asking that the kept copy does not. */
  | { id: string; status: 'confirm'; tools: string[]; digest: string }
  | { id: string; status: 'failed'; reason: string }

/** Kettu 内置技能的完整元数据与内容。 */
export interface BuiltinSkillInfo {
  name: string
  description: string
  enabled: boolean
  /** 所属的 Kettu 内置 MCP 能力组。 */
  group?: KettuBuiltinGroup
  /** 是否因所属内置 MCP 能力组已关闭而联动停用。 */
  disabledByGroup?: boolean
  skillMd: string
  files: SkillFileEntry[]
}

/** 内置技能查询返回结果。 */
export interface BuiltinSkillsResult {
  skills: BuiltinSkillInfo[]
}

/** 托管主机上已安装的自定义 Command 条目（含来源与文件路径）。 */
export interface MarketCommandItem {
  name: string
  description: string
  inputHint?: string
  origin: 'user' | 'plugin'
  pluginId?: string
  file: string
}

/** 托管主机上已安装的自定义 Role 条目（含来源与文件路径）。 */
export interface MarketRoleItem {
  name: string
  title: string
  description: string
  suggests?: string
  origin: 'user' | 'plugin' | 'marketplace'
  pluginId?: string
  listingId?: string
  file: string
}

/** `market.commandsAndRoles` RPC 返回结果。 */
export interface CommandsAndRolesResult {
  commands: MarketCommandItem[]
  roles: MarketRoleItem[]
  commandsDir: string
  rolesDir: string
}

export interface MarketSkills {
  catalog: CatalogSkill[]
  own: AgentOwnSkill[]
  error: string | null // the repositories that could not be read and why; theirs come from the cache
  stale?: boolean // as MarketCatalog's
  repositories?: SkillRepository[] // in the catalog's order; absent from older hosts
  builtIn?: BuiltinSkill[] // Kettu's own, for the features that are on; absent from older hosts
}

/** The harnesses with plugins of their own, which Kettu only lists. */
export type PluginHarness = 'claude-code' | 'codex'
export type PluginScope = 'user' | 'project' | 'local'

/** A plugin in one agent's own configuration. */
export interface AgentOwnPlugin {
  id: string // <name>@<marketplace>, as the harness names it
  harness: PluginHarness
  agentId: AgentId
  version: string | null
  scope: PluginScope
  enabled: boolean
  projectPath: string | null // for a project or local scope
}

export interface AgentOwnPlugins {
  plugins: AgentOwnPlugin[]
  errors: { agentId: AgentId; message: string }[]
}

// Words a lowercase name holds that read wrong with only their first letter capitalized.
const CASED: Record<string, string> = {
  ai: 'AI',
  api: 'API',
  aspnet: 'ASP.NET',
  aws: 'AWS',
  cd: 'CD',
  cf: 'CF',
  chatgpt: 'ChatGPT',
  ci: 'CI',
  claude: 'Claude',
  cli: 'CLI',
  codex: 'Codex',
  css: 'CSS',
  csv: 'CSV',
  devops: 'DevOps',
  docx: 'DOCX',
  gh: 'gh',
  github: 'GitHub',
  gitlab: 'GitLab',
  graphql: 'GraphQL',
  html: 'HTML',
  http: 'HTTP',
  https: 'HTTPS',
  ios: 'iOS',
  js: 'JS',
  json: 'JSON',
  k8s: 'K8s',
  llm: 'LLM',
  lsp: 'LSP',
  macos: 'macOS',
  mcp: 'MCP',
  md: 'MD',
  nextjs: 'Next.js',
  nodejs: 'Node.js',
  oauth: 'OAuth',
  openai: 'OpenAI',
  pdf: 'PDF',
  postgres: 'Postgres',
  postgresql: 'PostgreSQL',
  pptx: 'PPTX',
  pr: 'PR',
  react: 'React',
  rest: 'REST',
  sdk: 'SDK',
  seo: 'SEO',
  sql: 'SQL',
  ssh: 'SSH',
  svg: 'SVG',
  ts: 'TS',
  typescript: 'TypeScript',
  ui: 'UI',
  url: 'URL',
  ux: 'UX',
  xlsx: 'XLSX',
  yaml: 'YAML',
}

const SLUG_TITLES: Record<string, string> = {
  'aspnet-core': 'ASP.NET Core',
  'chatgpt-apps': 'ChatGPT Apps',
  'next-js': 'Next.js',
  'node-js': 'Node.js',
}

/** A name to show for a slug such as `code-review` (Code review); other names stay as they are. */
export function displayTitle(name: string): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) return name
  const normalized = name.replace(/_/g, '-')
  if (Object.hasOwn(SLUG_TITLES, normalized)) return SLUG_TITLES[normalized]!
  const words = name.split(/[-_]+/).filter(Boolean)
  return words
    .map((word, i) => CASED[word] ?? (i === 0 ? word[0].toUpperCase() + word.slice(1) : word))
    .join(' ')
}

/** What to call a skill in the interface: the name its author gave it, or a title for its slug. */
export function skillTitle(skill: { name: string; displayName?: string }): string {
  return skill.displayName ?? displayTitle(skill.name)
}
