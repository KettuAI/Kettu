// The Marketplace's skills: the catalog of the skill repositories the app lists, each unpacked into
// the host's data and checked again a day on; the skills Kettu keeps on the host, copied from that
// catalog, a GitHub folder or a local one; what each agent is handed at a session's start, Kettu's
// own skills with them; and the skills the agents have of their own, read only.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import {
  normalizeLocalCustomSkillId,
  type HostSyncAppliedCustomSkill,
  type HostSyncCustomSkillFile,
  type HostSyncCustomSkillInput,
  type HostSyncCustomSkillItem,
} from '@shared/config-sync-bridge'
import {
  ADD_CANCELLED,
  MARKET_KEPT_MS,
  SKILL_NAME,
  MAX_SKILL_DISPLAY_NAME,
  servedAs,
  catalogSkillId,
  skillNameProblem,
  type AgentOwnSkill,
  type BuiltinSkillInfo,
  type BuiltinSkillsResult,
  type CatalogSkill,
  type ExternalSkillConflictStrategy,
  type ExternalSkillImportResult,
  type LocalSkillPreview,
  type LocalSkillSource,
  type LocalSkillSourcesResult,
  type LocalSkillSyncItem,
  type LocalSkillSyncResult,
  type MarketSkill,
  type MarketSkillRepository,
  type MarketSkills,
  type SkillFileEntry,
  type SkillFilesResult,
  type SkillRecentUpdate,
  type SkillRepository,
  type SkillSource,
  type SkillUpdateInfo,
  type SkillUpdatesResult,
} from '@shared/marketplace'
import { servedInProject } from '@shared/mcp-insight'
import { carriesTool, isForChosenBots, type BotCarry } from '@shared/bot-tools'
import {
  cleanSyncedSkillDescription,
  isSyncBinaryFile,
  validateSyncSkillRelativePath,
} from './skill-sync-files'
import type { MarketInspectLocalResult } from '@shared/market-inspect'
import { RECENT_UPDATE_WINDOW_MS } from '@shared/skill-usage'
import type { Platform } from '@shared/platform'
import { harnessOf, type AgentId } from '@shared/thread'
import type { SkillsListResponse } from '../codex/protocol'
import type { SessionOptions } from '../connection'
import { HostError } from '../errors'
import type { Env } from '../find-command'
import { BUILTIN_SKILL_GROUP } from '@shared/kettu-builtin'
import {
  allKettuSkills,
  isSkillDisabledByGroup,
  kettuSkills,
  type GuideFlags,
} from '../guide/guide'
import { kettuSkillDirs, kettuSkillRoot, writeKettuSkills } from '../guide/skill-files'
import { t, translate } from '../i18n'
import { limiter } from '../map-limit'
import { replacedName, replacedPath } from '../replace-folder'
import { JsonFile, renameWithRetry, type LogFn } from '../storage'
import { kettuId, listingIdOf } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { skillRoute, type SessionSkill } from './skill-tools'
import { modeOf, type DownloadedFile } from './community'
import { frontmatter } from './frontmatter'
import { isIgnoredSkillEntry, SKILL_IGNORED_DIRS } from './ignored-entries'
import { logText } from '../localized-error'
import {
  SKILL_FILE,
  SKILL_LIMITS,
  SKILL_MD_BYTES,
  SKILL_REPOSITORIES,
  TREE_SKILL_LIMITS,
  allowedTools,
  importedSkillFields,
  inferSkillCategory,
  limitsOf,
  repositoryId,
  repositorySkills,
  repositoryUrl,
  skillFields,
  skillLicense,
  treeFolder,
  treeSkills,
  type NamesBefore,
  type ImportedSkillFields,
  type RepositorySkills,
  type SkillRepositorySpec,
} from './skill-catalog'
import {
  isRecord,
  isText,
  namingOf,
  type RepositoryCopy,
  type SkillsCatalogFile,
} from './skill-catalog-file'
import { recoverSkillFolders, writeSyncedFiles } from './skill-folders'
import {
  SkillDownloads,
  copyFolder,
  folderList,
  readPending,
  writePending,
  type DiskSpace,
  type WriteSkill,
} from './skill-download'
import { SkillCopies, type CopiedSkill, type KeepArchive } from './skill-copies'
import { GithubLimitError, commitAt, filesAt, treeAt, type TreeFile } from './github-tree'
import {
  DEFAULT_GITHUB_REF,
  archiveTooLarge,
  branchHead,
  downloadTarball,
  fetchTarball,
  folderFiles,
  githubOriginUrl,
  githubSource,
  limitMessage,
  overLimit,
  readTarball,
  tarballUrl,
  type GithubSource,
  type TarFile,
  type TarLimits,
} from './tarball'

export { SKILL_NAME }
export { skillsCatalogFile, type RepositoryCopy } from './skill-catalog-file'

/** A copied skill's folder stays this long without an entry, which the settings add after it. */
export const PRUNE_GRACE_MS = 10 * 60_000
const TAR_LIMITS: TarLimits = {
  downloadBytes: 64 * 1024 * 1024,
  unpackedBytes: 256 * 1024 * 1024,
  timeoutMs: 120_000,
}
/** Repositories of the catalog read at once; the others wait their turn. */
const READS_AT_ONCE = 4
/** Local sources read at once to compare, each held in memory up to the limits below. */
const COMPARES_AT_ONCE = 2
/** How much of a source's digest its copy's folder is named after; the rest of the name is random. */
const COPY_DIGEST = 12
const COPY_RANDOM_BYTES = 2
/** An archive, or a folder inside one, that a skill was added from. */
const ARCHIVE_ORIGIN = /\.zip(?:[\\/]|$)/i
/** Claude Code's plugins that link synced copies, by the copies they link. */
const COPIES_PLUGIN = /-v[0-9a-f]{12}(-kettu)?$/
/** A plugin of what a Bot's or a project's sessions get, written again when one starts. */
const SESSION_PLUGIN = /-(?:bot|project)-[0-9a-f]{12}(-v[0-9a-f]{12})?$/
const MAX_CHILD_SKILL_SCAN = 256
const PARTIAL = '.partial-'
const RM_ASIDE = { recursive: true, force: true, maxRetries: 4, retryDelay: 50 } as const
/** An update check reads a repository's commit from GitHub's API at most this often. */
const FOLDER_CHECK_MS = 60 * 60_000
/** 自建纯文本 Skill 云同步单文件体积上限（与主进程 provider.ts 对齐：128 KB）。 */
const SYNC_CUSTOM_SKILL_MAX_FILE_BYTES = 128 * 1024
/** 自建纯文本 Skill 云同步单目录总体积上限（与主进程 provider.ts 对齐：512 KB）。 */
const SYNC_CUSTOM_SKILL_MAX_TOTAL_BYTES = 512 * 1024
/** Saves a changed skill in the settings; a rejection puts its folders back. */
export type SaveSkill = (skill: MarketSkill) => Promise<unknown>

interface KeepOptions {
  /** Set for a copy that has versions, whose version before is then kept to roll back to. */
  nextVersion?: string | null
  automatic?: boolean
  save?: () => Promise<unknown> | undefined
}

interface FolderMove {
  from: string
  to: string
}

/** A failed change whose folders still have to go back. */
interface UnrestoredChange {
  name: string
  moves: FolderMove[]
  /** Every folder the change holds, those already back too. */
  folders: string[]
  /** Where the skill's own files are until they are back. */
  kept: string
  error: string
}

interface StoredSkillRollback {
  id: string
  dir: string
  previous: MarketSkill
  toVersion: string | null
  updatedAt: number
  automatic?: boolean
}

interface SkillRollbacksFile {
  version: 1
  entries: Record<string, StoredSkillRollback>
}

const ROLLBACK_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const SKILL_SOURCES = new Set<MarketSkill['source']>([
  'catalog',
  'github',
  'local',
  'kettu',
  'plugin',
])

function parseStoredSkill(raw: unknown): MarketSkill | null {
  if (!isRecord(raw)) return null
  if (
    typeof raw.id !== 'string' ||
    !raw.id ||
    typeof raw.name !== 'string' ||
    !SKILL_NAME.test(raw.name) ||
    typeof raw.description !== 'string' ||
    typeof raw.source !== 'string' ||
    !SKILL_SOURCES.has(raw.source as MarketSkill['source']) ||
    typeof raw.origin !== 'string' ||
    (raw.version !== null && typeof raw.version !== 'string') ||
    typeof raw.on !== 'boolean'
  ) {
    return null
  }
  const agents =
    raw.agents === 'all'
      ? 'all'
      : Array.isArray(raw.agents) && raw.agents.every((a) => typeof a === 'string')
        ? (raw.agents as AgentId[])
        : null
  if (!agents) return null
  const { displayName } = raw
  const shown = isText(displayName, MAX_SKILL_DISPLAY_NAME * 2) && displayName !== ''
  return {
    id: raw.id,
    name: raw.name,
    ...(shown ? { displayName } : {}),
    description: raw.description,
    source: raw.source as MarketSkill['source'],
    origin: raw.origin,
    version: raw.version,
    agents,
    on: raw.on,
  }
}

function parseSkillRollbacksFile(data: Record<string, unknown>): SkillRollbacksFile | string {
  if (!isRecord(data.entries)) return 'entries is not an object'
  const entries: Record<string, StoredSkillRollback> = {}
  for (const [id, raw] of Object.entries(data.entries)) {
    if (!id || !isRecord(raw)) continue
    if (
      typeof raw.dir !== 'string' ||
      !/^[a-z0-9-]+$/.test(raw.dir) ||
      typeof raw.updatedAt !== 'number' ||
      !Number.isFinite(raw.updatedAt) ||
      (raw.toVersion !== null && typeof raw.toVersion !== 'string')
    ) {
      continue
    }
    const previous = parseStoredSkill(raw.previous)
    if (!previous || previous.id !== id) continue
    entries[id] = {
      id,
      dir: raw.dir,
      previous,
      toVersion: raw.toVersion,
      updatedAt: raw.updatedAt,
      ...(raw.automatic === true ? { automatic: true } : {}),
    }
  }
  return { version: 1, entries }
}

function skillRollbacksFile(userDataPath: string, log: LogFn): JsonFile<SkillRollbacksFile> {
  return new JsonFile<SkillRollbacksFile>({
    file: path.join(userDataPath, 'state', 'market-skill-rollbacks.json'),
    version: 1,
    migrations: {},
    parse: parseSkillRollbacksFile,
    empty: () => ({ version: 1, entries: {} }),
    log,
  })
}

/** The folder a kept skill lives under, from its id alone: one root that holds that one skill. */
export function skillFolder(id: string): string {
  const slug = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return `${slug}-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`
}

/**
 * The folder a kept skill's files are in: the one of its id, or the copy its last sync with its
 * local source wrote beside it.
 */
function keptFolder(skill: Pick<MarketSkill, 'id' | 'copy'>): string {
  const folder = skillFolder(skill.id)
  return skill.copy === undefined ? folder : `${folder}-${skill.copy}`
}

/** What decides the skills of a session, besides its agent. */
export interface SkillReach {
  /** The skills a workflow step or a command names, which the session gets whatever agent it has. */
  step?: readonly string[]
  /** The set of the session's Bot, null for an ordinary session. */
  carry?: BotCarry | null
  /** The project the session belongs to; left out where projects do not matter. */
  project?: string
}

/** Whether a kept skill goes to an agent, in one project at least. */
export function skillFor(skill: MarketSkill, agentId: AgentId): boolean {
  return carriesTool('skill', skill, null, agentId)
}

/**
 * The folders under `root` that hold no skill the settings keep, and were not written in the last
 * ten minutes, since the settings name a new skill only after its files are copied.
 */
export function prunable(
  folders: readonly { name: string; modifiedAt: number }[],
  kept: ReadonlySet<string>,
  now: number,
): string[] {
  return folders
    .filter((folder) => !kept.has(folder.name) && now - folder.modifiedAt >= PRUNE_GRACE_MS)
    .map((folder) => folder.name)
}

const githubSkillId = ({ owner, repo }: GithubSource, folder: string): string =>
  `github:${owner}/${repo}${folder ? `/${folder}` : ''}`

/** The folders of an archive that hold a SKILL.md, under `under`, deepest last. */
export function skillDirs(
  archive: { files: readonly { path: string }[] },
  under: string,
): string[] {
  const prefix = under === '' ? '' : `${under}/`
  return archive.files
    .map((file) => file.path)
    .filter(
      (file) =>
        file === `${prefix}${SKILL_FILE}` ||
        (file.startsWith(prefix) && file.endsWith(`/${SKILL_FILE}`)),
    )
    .map((file) => file.slice(0, Math.max(0, file.length - SKILL_FILE.length - 1)))
    .sort()
}

/** A skill's name and description from its SKILL.md, or why it is not a skill Kettu keeps. */
export function skillInfo(text: string, fallback: string): { name: string; description: string } {
  try {
    return skillFields(text, fallback)
  } catch (error) {
    throw new HostError('invalid_params', (error as Error).message)
  }
}

/** The fields of a skill the user adds, whose own name need not be a valid one. */
function importedInfo(text: string, folder: string): ImportedSkillFields {
  try {
    return importedSkillFields(text, folder)
  } catch (error) {
    throw new HostError('invalid_params', (error as Error).message)
  }
}

/** The entry's name to show, left out when the SKILL.md's own name is the skill's name. */
function shownName(info: ImportedSkillFields): Pick<MarketSkill, 'displayName'> {
  return info.displayName === null ? {} : { displayName: info.displayName }
}

/**
 * The files to keep under `name`. Some agents know a skill by its folder, others by its SKILL.md,
 * and some refuse one whose two names differ, so the copy says the name its folder has.
 */
function filesNamed(files: SkillFiles, info: ImportedSkillFields, name: string): SkillFiles {
  return info.declared === name ? files : rewriteSkillName(files, name)
}

/** The skill Kettu keeps under another id with this name, which an agent would take for it. */
function sameName(kept: readonly MarketSkill[], id: string, name: string): MarketSkill | null {
  return kept.find((skill) => skill.name === name && skill.id !== id) ?? null
}

/** Moves folders back, last first; what is back leaves `moves`, so a retry goes on from there. */
async function undoMoves(moves: FolderMove[]): Promise<void> {
  for (let move = moves.at(-1); move; move = moves.at(-1)) {
    await renameWithRetry(move.to, move.from)
    moves.pop()
  }
}

/** A plugin's links by name: `first` as named, then `rest`, a taken name numbered from 2. */
function linkNames(
  first: readonly [string, string][],
  rest: readonly [string, string][],
): Map<string, string> {
  const wanted = new Map(first)
  for (const [name, target] of rest) {
    let link = name
    for (let n = 2; wanted.has(link); n++) link = `${name}-${n}`
    wanted.set(link, target)
  }
  return wanted
}

/**
 * OpenCode's environment with Kettu's skill folders added to `OPENCODE_CONFIG_CONTENT`, the
 * configuration it reads beside the user's files; the user's own value keeps what it says.
 */
export function opencodeEnv(env: Env, roots: readonly string[], log?: LogFn): Env {
  if (roots.length === 0) return env
  const own = env.OPENCODE_CONFIG_CONTENT
  let config: Record<string, unknown> = {}
  if (own !== undefined && own.trim() !== '') {
    try {
      const parsed = JSON.parse(own) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error()
      config = parsed as Record<string, unknown>
    } catch {
      log?.('warn', 'OPENCODE_CONFIG_CONTENT is not a JSON object; OpenCode gets no Kettu skills')
      return env
    }
  }
  const skills = config.skills
  const before = Array.isArray(skills)
    ? skills
    : typeof skills === 'object' &&
        skills !== null &&
        Array.isArray((skills as { paths?: unknown }).paths)
      ? (skills as { paths: unknown[] }).paths
      : []
  return {
    ...env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, skills: [...before, ...roots] }),
  }
}

export interface SkillsDeps {
  /** The settings could not be read, so what they do not name is not gone. */
  settingsUnread?(): boolean
  userDataPath: string
  file: JsonFile<SkillsCatalogFile>
  log: LogFn
  platform: Platform
  home: string
  /** The skills the settings keep. */
  settings(): readonly MarketSkill[]
  /** The agents that are turned on. */
  agents(): AgentId[]
  /** The agent's own configuration folder. */
  configFolder(agentId: AgentId): string | null
  /** Codex's own skills from the agent's app-server; null when it is not installed. */
  codexSkills(agentId: AgentId): Promise<SkillsListResponse | null>
  /** A skill listing of the Kettu Marketplace, its current version downloaded and checked. */
  kettu(id: string): Promise<{ listing: MarketListing; files: DownloadedFile[] }>
  /** 查询云端社区技能的当前最新版本，用于批量更新检查；未提供时跳过社区更新检查。 */
  kettuLatestVersion?(listingId: string): Promise<string | null>
  /**
   * The features that decide which of Kettu's own skills an agent that reaches Kettu's server is
   * handed; without it, none.
   */
  ownSkills?(): GuideFlags
  /** Whether Kettu's server is on for the agent, as a process of it that starts now takes it. */
  kettuOn?(agentId: AgentId): boolean
  /** Checks a file or folder to add; the skills of an archive are kept with `keep`. */
  inspect?(target: string, keep: KeepArchive): Promise<MarketInspectLocalResult>
  /** The catalog's repositories; the app's list when not given. */
  repositories?: readonly SkillRepositorySpec[]
  fetch?: typeof fetch
  now?: () => number
  space?: DiskSpace
  /** How many of the files of a catalog skill are read, while they are. */
  progress?(id: string, done: number, total: number): void
}

/** What a read of a repository left: whether there is a copy, and whether it is old. */
interface CopyState {
  read: boolean
  stale: boolean
}

/** What a read of a repository found, when it is not what the copy holds. */
interface RepositoryRead extends RepositorySkills {
  commit: string | null
  etag: string | null
}

/** A skill found in a GitHub repository: its files from the archive, or the list to read them by. */
type FoundSkill = { folder: string } & (
  { commit: string | null; files: SkillFiles } | { commit: string; tree: TreeFile[] }
)

/** A copied skill's files, each by its path inside the skill's folder. */
type SkillFiles = Pick<TarFile, 'path' | 'data' | 'mode'>[]

/** A skill's local source as just read, and the digest of all its files. */
interface SourceRead extends Pick<LocalSkill, 'files' | 'info' | 'text'> {
  digest: string
}

/** A skill read from a local folder, or from the copy of an archive. */
interface LocalSkill {
  folder: string
  /** What the skill is kept as having come from. */
  origin: string
  files: SkillFiles
  text: string
  info: ImportedSkillFields
  copy: CopiedSkill | null
}

export class MarketSkillsService {
  private kept: SkillsCatalogFile | null = null
  private loading: Promise<SkillsCatalogFile> | null = null
  /** The reads under way, by repository. */
  private readonly reading = new Map<string, Promise<void>>()
  private readonly turn = limiter(READS_AT_ONCE)
  /** Why each repository's last read failed, until one succeeds. */
  private readonly failures = new Map<string, string>()
  /** When GitHub answers again, for each repository whose last read was over its limit. */
  private readonly retries = new Map<string, number>()
  /** The skills whose other files are being read, by the list of them. */
  private readonly completing = new Map<string, { task: Promise<void>; abort: AbortController }>()
  /** The installs of skills read by folder that are under way, by the skill's folder. */
  private readonly adding = new Map<string, AbortController>()
  private readonly downloads: SkillDownloads
  /** Repositories added by hand whose archive was over the limit, so it is not tried again. */
  private readonly oversized = new Set<string>()
  /** The kept skills' folders on disk, by folder name. */
  private present = new Set<string>()
  /** The skills the settings kept at the last sync, by id; null before the first. */
  private known: Map<string, MarketSkill> | null = null
  /**
   * The skills that left the settings lately, by id, with when: their folders stay for the grace,
   * counted from then, so Undo of the removal brings each back as it was.
   */
  private readonly removed = new Map<string, { skill: MarketSkill; at: number }>()
  /** Each Claude Code agent's generated plugin of the Marketplace's skills. */
  private readonly plugins = new Map<AgentId, string>()
  /** The same with Kettu's own skills, for a session that reaches Kettu's server. */
  private readonly kettuPlugins = new Map<AgentId, string>()
  /** The Claude Code agents whose plugins are written. */
  private readonly written = new Set<AgentId>()
  /**
   * The folders of Kettu's own skills handed to agents since the host started: they may still read
   * them, so a sync keeps them until the next start.
   */
  private readonly handedOwn = new Set<string>()
  /**
   * The folders of the Marketplace's skills handed to agents since the host started, and Claude
   * Code's plugins of them: one a sync with a local source replaced stays until the next start.
   */
  private readonly handed = new Set<string>()
  private readonly compare = limiter(COMPARES_AT_ONCE)
  private syncing: Promise<void> = Promise.resolve()
  private readonly now: () => number
  private readonly rollbackFile: JsonFile<SkillRollbacksFile>
  private rollbacks: SkillRollbacksFile | null = null
  private loadingRollbacks: Promise<SkillRollbacksFile> | null = null
  /** What a crash left of a change to the folders, settled once before the first change. */
  private recovering: Promise<void> | null = null
  /** The changes to kept skills' folders, one at a time. */
  private changing: Promise<unknown> = Promise.resolve()
  /** Folders a change still moves or may put back, which a sync leaves alone. */
  private readonly held = new Set<string>()
  /** By skill, the failed change that could not be undone yet. */
  private readonly unrestored = new Map<string, UnrestoredChange>()
  /** The archives whose skills are being added, unpacked. */
  private readonly copies: SkillCopies

  constructor(private readonly deps: SkillsDeps) {
    this.copies = new SkillCopies(path.join(this.root, 'unpacked'), deps.log)
    this.downloads = new SkillDownloads({
      root: path.join(this.root, 'downloads'),
      log: deps.log,
      fetch: deps.fetch,
      space: deps.space,
    })
    this.now = deps.now ?? Date.now
    this.rollbackFile = skillRollbacksFile(deps.userDataPath, deps.log)
  }

  private get root(): string {
    return path.join(this.deps.userDataPath, 'marketplace')
  }

  private get store(): string {
    return path.join(this.root, 'skills')
  }

  private get rollbackStore(): string {
    return path.join(this.root, 'skill-rollbacks')
  }

  private loadRollbacks(): Promise<SkillRollbacksFile> {
    if (this.rollbacks) return Promise.resolve(this.rollbacks)
    if (!this.loadingRollbacks) {
      this.loadingRollbacks = this.rollbackFile.load().then((loaded) => {
        this.rollbacks = loaded
        return loaded
      })
    }
    return this.loadingRollbacks
  }

  private saveRollbacks(data: SkillRollbacksFile): void {
    this.rollbackFile.save({
      version: 1,
      entries: Object.fromEntries(
        Object.entries(data.entries).map(([id, entry]) => [
          id,
          { ...entry, previous: { ...entry.previous } },
        ]),
      ),
    })
  }

  /** 返回托管技能库的磁盘根目录，供终端受管软链同步核验归属使用。 */
  managedStoreRoot(): string {
    return this.store
  }

  /** 返回单个托管技能在磁盘上的真实目录（含 SKILL.md）。 */
  managedSkillDir(skill: Pick<MarketSkill, 'id' | 'name' | 'copy'>): string {
    return path.join(this.store, keptFolder(skill), skill.name)
  }

  /**
   * 导出用户自建纯文本 Skill 目录（仅 `source === 'local'`，与 Marketplace 引用 `refs` 及插件技能彻底区分），
   * 递归读取纯文本文件并跳过符号链接与二进制文件，交由主进程 provider.ts 做进一步脱敏与上限校验。
   */
  async exportCustomSkillsForSync(): Promise<HostSyncCustomSkillInput[]> {
    const customSkills = this.deps.settings().filter((skill) => skill.source === 'local')
    const out: HostSyncCustomSkillInput[] = []

    for (const skill of customSkills) {
      const dir = this.managedSkillDir(skill)
      const rootInfo = await lstat(dir).catch(() => null)
      if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) continue

      const files: HostSyncCustomSkillFile[] = []
      let totalBytes = 0
      const walk = async (currentDir: string, prefix: string, depth: number): Promise<void> => {
        if (depth > 16) return
        const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
          if (isIgnoredSkillEntry(entry)) continue
          const full = path.join(currentDir, entry.name)
          const info = await lstat(full).catch(() => null)
          // 严禁跟随任何符号链接（包括目录与文件软链）
          if (!info || info.isSymbolicLink()) continue
          const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
          if (info.isDirectory()) {
            await walk(full, relativePath, depth + 1)
            continue
          }
          if (!info.isFile()) continue
          if (info.size > SYNC_CUSTOM_SKILL_MAX_FILE_BYTES) continue
          const safeRel = validateSyncSkillRelativePath(relativePath)
          if (!safeRel) continue
          const buf = await readFile(full).catch(() => null)
          if (!buf || isSyncBinaryFile(safeRel, buf)) continue
          if (totalBytes + buf.byteLength > SYNC_CUSTOM_SKILL_MAX_TOTAL_BYTES) continue
          totalBytes += buf.byteLength
          files.push({
            relativePath: safeRel,
            content: buf.toString('utf8'),
          })
        }
      }

      await walk(dir, '', 0)
      if (files.length === 0 || !files.some((file) => file.relativePath === SKILL_FILE)) continue
      files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      out.push({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        agents: skill.agents === 'all' ? 'all' : [...skill.agents],
        on: Boolean(skill.on),
        files,
      })
    }

    return out
  }

  /**
   * 原子写入来自云同步的自建纯文本 Skill 目录：
   * 严格拦截路径穿越（`..` / 绝对路径 / 空字节）、符号链接穿越、二进制文件与体积超限。
   */
  async syncUpsertCustomSkill(item: HostSyncCustomSkillItem): Promise<HostSyncAppliedCustomSkill> {
    if (!SKILL_NAME.test(item.name)) {
      throw new HostError('invalid_params', `Invalid synced custom skill name: ${item.name}`)
    }
    if (!Array.isArray(item.files) || item.files.length === 0) {
      throw new HostError('invalid_params', `Synced custom skill "${item.id}" contains no files`)
    }

    const seenPaths = new Set<string>()
    let totalBytes = 0
    const skillFiles: SkillFiles = []

    for (const file of item.files) {
      const safeRel = validateSyncSkillRelativePath(file.relativePath)
      if (!safeRel) {
        throw new HostError(
          'invalid_params',
          `Rejected unsafe relativePath in synced custom skill "${item.id}": ${file.relativePath}`,
        )
      }
      const dedupKey = safeRel.normalize('NFC').toLowerCase()
      if (seenPaths.has(dedupKey)) {
        throw new HostError(
          'invalid_params',
          `Duplicate path in synced custom skill "${item.id}": ${safeRel}`,
        )
      }
      seenPaths.add(dedupKey)
      if (typeof file.content !== 'string' || file.content.includes('\0')) {
        throw new HostError(
          'invalid_params',
          `Rejected binary or invalid content in synced custom skill "${item.id}": ${safeRel}`,
        )
      }
      const buf = Buffer.from(file.content, 'utf8')
      if (isSyncBinaryFile(safeRel, buf)) {
        throw new HostError(
          'invalid_params',
          `Rejected binary file in synced custom skill "${item.id}": ${safeRel}`,
        )
      }
      if (buf.byteLength > SYNC_CUSTOM_SKILL_MAX_FILE_BYTES) {
        throw new HostError(
          'invalid_params',
          `File "${safeRel}" in synced custom skill "${item.id}" exceeds size limit`,
        )
      }
      totalBytes += buf.byteLength
      if (totalBytes > SYNC_CUSTOM_SKILL_MAX_TOTAL_BYTES) {
        throw new HostError(
          'invalid_params',
          `Synced custom skill "${item.id}" exceeds total size limit`,
        )
      }
      skillFiles.push({ path: safeRel, data: buf, mode: 0o644 })
    }

    if (!skillFiles.some((file) => file.path === SKILL_FILE)) {
      throw new HostError(
        'invalid_params',
        `Synced custom skill "${item.id}" is missing ${SKILL_FILE}`,
      )
    }

    const parsedInfo = skillInfo(skillText(skillFiles), item.name)
    const localId = normalizeLocalCustomSkillId(item.id)
    const folderName = await this.changeSkill(localId, () =>
      this.writeSynced(localId, item.name, skillFiles),
    )
    this.present.add(folderName)
    return {
      originalId: item.id,
      id: localId,
      name: item.name,
      description: cleanSyncedSkillDescription(
        item.description || parsedInfo.description,
        item.name,
      ),
      managedDir: path.join(this.store, folderName, item.name),
      agents: item.agents === 'all' ? 'all' : [...item.agents],
      on: Boolean(item.on),
    }
  }

  /** Writes a synced skill's files in place of the copy before, and gives its folder's name. */
  private async writeSynced(id: string, name: string, files: SkillFiles): Promise<string> {
    const folderName = keptFolder(this.deps.settings().find((skill) => skill.id === id) ?? { id })
    await mkdir(this.store, { recursive: true })
    const partial = path.join(await realpath(this.store), `${PARTIAL}${randomUUID()}`)
    const target = path.join(this.store, folderName)
    const aside = replacedPath(target)
    try {
      await writeSyncedFiles(path.join(partial, name), files)
      const there = await lstat(target).catch(() => null)
      const moves = [...(there ? [{ from: target, to: aside }] : []), { from: partial, to: target }]
      await this.moveFolders(id, name, moves, async () => {})
    } catch (error) {
      await rm(partial, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    await rm(aside, RM_ASIDE).catch(() => {})
    return folderName
  }

  /** 安全清理远端已删除的自建 Skill 托管目录。 */
  syncDeleteCustomSkill(rawId: string): Promise<boolean> {
    const localId = normalizeLocalCustomSkillId(rawId)
    const folderName = skillFolder(localId)
    return this.inTurn(async () => {
      await this.recovered()
      const entries = await readdir(this.store).catch(() => [])
      const own = (name: string) => name === folderName || name.startsWith(`${folderName}-`)
      // The old copies go first, so that none is put back for a skill that is gone.
      const folders = [
        ...entries.filter((name) => own(replacedName(name) ?? '')),
        ...entries.filter(own),
      ]
      for (const name of folders) {
        await rm(path.join(this.store, name), { recursive: true, force: true })
        this.present.delete(name)
      }
      for (const folder of this.unrestored.get(localId)?.folders ?? []) this.held.delete(folder)
      this.unrestored.delete(localId)
      return folders.length > 0
    })
  }

  /** Where Kettu's own skills are kept. */
  private get kettuRoot(): string {
    return path.join(this.root, 'kettu-skills')
  }

  private get specs(): readonly SkillRepositorySpec[] {
    return this.deps.repositories ?? SKILL_REPOSITORIES
  }

  private catalogDir(spec: SkillRepositorySpec, dir: string): string {
    return path.join(this.root, 'catalog', `${spec.owner}-${spec.repo}`, dir)
  }

  /**
   * The catalog and the agents' own skills; the repositories are read a few at a time, each again a
   * day on or on `refresh`. `cached` reads none and takes the copies there are, however old, saying
   * which are, and which repositories have none yet.
   */
  async skills(refresh = false, cached = false): Promise<MarketSkills> {
    const [states, own] = await Promise.all([
      Promise.all(this.specs.map((spec) => this.readRepository(spec, refresh, cached))),
      this.ownSkills(),
    ])
    const kept = await this.load()
    const repositories = this.specs.map((spec, i) => this.repositoryOf(spec, states[i]!))
    const catalog = this.specs.flatMap((spec, i) => this.catalogOf(spec, kept, states[i]!))
    const failed = repositories.filter((repository) => repository.error !== null)
    const error =
      failed.length === 0 ? null : failed.map((r) => `${r.id}: ${r.error ?? ''}`).join('; ')
    const stale = states.some((state) => state.stale || !state.read)
    const flags = this.deps.ownSkills?.()
    const disabled = new Set(flags?.disabledSkills ?? [])
    const builtIn = flags
      ? allKettuSkills(flags).map(({ name, description }) => {
          const group = BUILTIN_SKILL_GROUP[name]
          const disabledByGroup = isSkillDisabledByGroup(name, flags)
          return {
            name,
            description,
            enabled: !disabledByGroup && !disabled.has(name),
            ...(group ? { group } : {}),
            ...(disabledByGroup ? { disabledByGroup: true } : {}),
          }
        })
      : []
    return { catalog, own, error, ...(cached && { stale }), repositories, builtIn }
  }

  /** 返回当前功能配置下全部内置 kettu-* 技能的元数据、开关状态及文件内容。 */
  builtinSkills(): BuiltinSkillsResult {
    const flags = this.deps.ownSkills?.()
    if (!flags) return { skills: [] }
    const disabled = new Set(flags.disabledSkills ?? [])
    const skills: BuiltinSkillInfo[] = allKettuSkills(flags).map((skill) => {
      const group = BUILTIN_SKILL_GROUP[skill.name]
      const disabledByGroup = isSkillDisabledByGroup(skill.name, flags)
      return {
        name: skill.name,
        description: skill.description,
        enabled: !disabledByGroup && !disabled.has(skill.name),
        ...(group ? { group } : {}),
        ...(disabledByGroup ? { disabledByGroup: true } : {}),
        skillMd: skill.text,
        files: [
          { path: SKILL_FILE, size: Buffer.byteLength(skill.text, 'utf8') },
          ...skill.files.map((file) => ({
            path: file.name,
            size: Buffer.byteLength(file.text, 'utf8'),
          })),
        ],
      }
    })
    return { skills }
  }

  /**
   * 读取已安装托管技能、内置技能或本地目录技能的 SKILL.md 与文件树。
   * 限制文件数量与 SKILL.md 读取字节数，拒绝路径穿越。
   */
  async skillFiles(params: {
    id: string
    kind?: 'installed' | 'builtin' | 'local'
    path?: string
  }): Promise<SkillFilesResult> {
    // 1. 内置技能优先匹配
    const flags = this.deps.ownSkills?.()
    if (params.kind === 'builtin' || (!params.kind && flags)) {
      const builtin = flags ? allKettuSkills(flags).find((item) => item.name === params.id) : null
      if (builtin) {
        return {
          name: builtin.name,
          description: builtin.description,
          skillMd: builtin.text,
          files: [
            { path: SKILL_FILE, size: Buffer.byteLength(builtin.text, 'utf8') },
            ...builtin.files.map((file) => ({
              path: file.name,
              size: Buffer.byteLength(file.text, 'utf8'),
            })),
          ],
        }
      }
      if (params.kind === 'builtin') {
        throw new HostError('not_found', t('marketSkills.noSuchSkill', { name: params.id }))
      }
    }

    // 2. 本地或外部 Agent 路径预览
    if (params.kind === 'local' || params.path) {
      const targetPath = params.path ?? params.id
      const folder = await resolveSkillFolder(targetPath)
      return readSkillTree(folder)
    }

    // 3. 已安装托管技能目录
    const kept = this.deps.settings().find((skill) => skill.id === params.id)
    if (kept) {
      const dir = this.managedSkillDir(kept)
      const exists = await stat(dir).catch(() => null)
      if (exists?.isDirectory()) {
        return readSkillTree(dir)
      }
    }

    // 4. 若尚未安装，但 id 命中本地已缓存的目录技能，同样支持预览其 SKILL.md 与文件树
    const parsed = catalogSkillId(params.id)
    if (parsed) {
      const spec = this.specs.find((item) => repositoryId(item) === parsed.repository)
      const copy = spec && (await this.wholeCopy(spec, parsed.name))
      if (spec && copy?.dir) {
        const dir = path.join(this.catalogDir(spec, copy.dir), parsed.name)
        const exists = await stat(dir).catch(() => null)
        if (exists?.isDirectory()) {
          const pending = await readPending(dir)
          if (pending === 'damaged') return readSkillTree(dir)
          // The list says what the folder holds, though not all of it is read.
          const listed = async (all: TreeFile[]): Promise<SkillFilesResult> => {
            const files = all.map((file) => ({ path: file.path, size: file.size }))
            files.sort((a, b) => a.path.localeCompare(b.path))
            const cut = files.length > MAX_TREE_FILES
            return {
              ...(await readSkillTree(dir)),
              files: files.slice(0, MAX_TREE_FILES),
              ...(cut && { truncated: true }),
            }
          }
          // Looking at a page never downloads a large skill; the install does.
          if (pending && overLimit(pending, SKILL_LIMITS, (file) => file.size))
            return listed(pending)
          try {
            await this.otherFiles(spec, copy, parsed.name)
          } catch (error) {
            this.deps.log('warn', `Could not read the files of ${params.id}: ${logText(error)}`)
            if (pending) return listed(pending)
          }
          return readSkillTree(dir)
        }
      }
    }

    throw new HostError('not_found', t('marketSkills.noSuchSkill', { name: params.id }))
  }

  /** Checks a file or folder to add. An archive's skills are previewed and added from a copy. */
  inspectLocal(target: string): Promise<MarketInspectLocalResult> {
    if (!this.deps.inspect) throw new HostError('internal', 'Local files cannot be checked')
    return this.deps.inspect(target, this.copies.keep)
  }

  /** The unpacked copies of archives, which plugins are installed from too. */
  get unpacked(): SkillCopies {
    return this.copies
  }

  /** Removes the copy of an archive a skill's folder is in, when the user adds none of it. */
  releaseLocal(folder: string): Promise<void> {
    return this.copies.release(folder)
  }

  /** The one skill of an archive, checked and unpacked. */
  private async unpackSkill(archive: string): Promise<string> {
    const { items } = await this.inspectLocal(archive)
    const skills = items.filter((item) => item.kind === 'skill')
    const valid = skills.filter((item) => item.valid)
    if (valid.length === 1) return valid[0]!.localPath!
    if (valid.length > 1) {
      await this.releaseLocal(valid[0]!.localPath!)
      throw new HostError(
        'invalid_params',
        t('marketSkills.manySkills', { url: archive, count: valid.length }),
      )
    }
    throw new HostError(
      'invalid_params',
      skills[0]?.problem ??
        t('marketSkills.folderNoSkillFile', { folder: archive, file: SKILL_FILE }),
    )
  }

  /** The skill in a local folder or an unpacked copy, its files read and checked. */
  private async readLocalSkill(input: string): Promise<LocalSkill> {
    const copy = this.copies.find(input)
    const folder = copy?.folder ?? (await resolveSkillFolder(input))
    await ensureSkillRoot(folder)
    const files = await readFolder(folder)
    if (!files.some((file) => file.path === SKILL_FILE)) {
      throw new HostError(
        'invalid_params',
        t('marketSkills.folderNoSkillFile', { folder, file: SKILL_FILE }),
      )
    }
    const text = skillText(files)
    const info = importedInfo(text, copy?.name ?? path.basename(folder))
    return { folder, origin: copy?.from ?? folder, files, text, info, copy }
  }

  /**
   * 预检本地文件夹（修复 #4027）：解析 SKILL.md 元数据、文件清单及同名冲突，绝不提前落盘。
   * An archive is unpacked first; the answer's `path` is then its copy, to install from.
   */
  async previewLocalSkill(input: string): Promise<LocalSkillPreview> {
    const isArchive =
      input.toLowerCase().endsWith('.zip') &&
      (await stat(input).catch(() => null))?.isFile() === true
    if (!isArchive) return this.previewSkill(input)
    const folder = await this.unpackSkill(input)
    try {
      return await this.previewSkill(folder)
    } catch (error) {
      await this.releaseLocal(folder)
      throw error
    }
  }

  private async previewSkill(input: string): Promise<LocalSkillPreview> {
    const { folder, files, text, info, copy } = await this.readLocalSkill(input)
    const license = skillLicense(text, files, null)
    const tools = allowedTools(text)
    const existing = this.deps.settings().find((skill) => skill.name === info.name) ?? null
    let conflict: LocalSkillPreview['conflict'] = null
    if (existing) {
      const existingText =
        (await readText(path.join(this.managedSkillDir(existing), SKILL_FILE))) ?? ''
      conflict = {
        id: existing.id,
        name: existing.name,
        origin: existing.origin,
        description: existing.description,
        skillMd: existingText,
      }
    }
    return {
      path: folder,
      ...(copy ? { unpackedFrom: copy.from } : {}),
      name: info.name ?? '',
      ...shownName(info),
      ...(info.name === null ? { needsName: true } : {}),
      description: info.description,
      license,
      allowedTools: tools,
      skillMd: text,
      files: files
        .map((file) => ({ path: file.path, size: file.data.byteLength }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      conflict,
    }
  }

  /**
   * 重新读取本地或托管技能的 SKILL.md 并刷新托管库副本：
   * - 对 `source === 'local'` 优先重新从原目录 `origin` 同步最新文件与元数据；
   * - 对其他托管技能从当前托管目录重读最新 SKILL.md 元数据。
   */
  async reloadSkill(id: string, save?: SaveSkill): Promise<MarketSkill> {
    const current = this.deps.settings().find((skill) => skill.id === id)
    if (!current) {
      throw new HostError('not_found', t('marketSkills.noSuchSkill', { name: id }))
    }
    const storedDir = this.managedSkillDir(current)
    if ((await this.sourceState(current)) === 'there') {
      return this.changeSkill(id, async () => {
        const read = await this.readSource(current)
        return this.replaceCopy(current, read, save)
      })
    }
    const folder = storedDir
    await ensureSkillRoot(folder)
    if (current.source === 'catalog' || current.source === 'github') {
      // It may be larger than what is held in memory, so its files are copied on the disk.
      const files = await folderList(folder, TREE_SKILL_LIMITS, { own: true })
      const info = skillInfo((await readText(path.join(folder, SKILL_FILE))) ?? '', current.name)
      const next = { ...current, name: info.name, description: info.description }
      const write: WriteSkill = (to) => copyFolder(folder, to, files)
      await this.keep(current.id, next.name, write, { save: () => save?.(next) })
      return next
    }
    const files = await readFolder(folder)
    if (!files.some((file) => file.path === SKILL_FILE)) {
      throw new HostError('invalid_params', t('marketSkills.noFile', { file: SKILL_FILE }))
    }
    let reloaded: MarketSkill
    let finalFiles = files
    if (current.source === 'local') {
      const info = importedInfo(skillText(files), path.basename(folder))
      // Preserve the managed name chosen when a local skill was imported (e.g. conflict rename).
      finalFiles = filesNamed(files, info, current.name)
      const { displayName, ...rest } = current
      // Kettu's own copy no longer says the name it was added with.
      const kept = displayName !== undefined
      reloaded = {
        ...rest,
        ...(kept ? { displayName } : shownName(info)),
        description: info.description,
      }
    } else {
      const info = skillInfo(skillText(files), current.name)
      reloaded = { ...current, name: info.name, description: info.description }
    }
    if (current.copy !== undefined) {
      // Its files are read from the copy itself, which a running session may use too.
      await this.changeSkill(id, async () => save?.(reloaded))
      return reloaded
    }
    await this.keep(current.id, reloaded.name, finalFiles, { save: () => save?.(reloaded) })
    return reloaded
  }

  /**
   * Whether the skill has a local source folder to compare with, and whether it is there. None for
   * one added from an archive, or whose folder is Kettu's own, as a skill synced from the user's
   * other computers has.
   */
  private async sourceState(skill: MarketSkill): Promise<'none' | 'there' | 'missing'> {
    if (skill.source !== 'local') return 'none'
    const inStore = path.relative(this.store, path.resolve(skill.origin))
    if (!inStore.startsWith('..') && !path.isAbsolute(inStore)) return 'none'
    let info
    try {
      info = await stat(skill.origin)
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
    if (info?.isDirectory()) return 'there'
    return ARCHIVE_ORIGIN.test(skill.origin) ? 'none' : 'missing'
  }

  /** A skill's local source, read whole and checked as it was when it was added. */
  private async readSource(skill: MarketSkill): Promise<SourceRead> {
    const { files, info, text } = await this.readLocalSkill(skill.origin)
    return { files, info, text, digest: filesDigest(files) }
  }

  /** Whether the kept files are those of the source just read. */
  private async matches(skill: MarketSkill, source: SourceRead): Promise<boolean> {
    // The copy is named after the source it was read from, whatever a script of it wrote there since.
    if (skill.copy !== undefined) {
      if (!skill.copy.startsWith(source.digest.slice(0, COPY_DIGEST))) return false
      return (await stat(this.managedSkillDir(skill)).catch(() => null))?.isDirectory() === true
    }
    return holdsFiles(
      this.managedSkillDir(skill),
      filesNamed(source.files, source.info, skill.name),
    )
  }

  /**
   * How each skill added from a local folder compares with that folder now, by its content. A
   * skill without such a folder is left out.
   */
  async localSources(ids?: readonly string[]): Promise<LocalSkillSourcesResult> {
    const kept = this.deps.settings().filter((skill) => !ids || ids.includes(skill.id))
    const sources: Record<string, LocalSkillSource> = {}
    await Promise.all(
      kept.map((skill) =>
        this.compare(async () => {
          const source = await this.compareSource(skill)
          if (source) sources[skill.id] = source
        }),
      ),
    )
    return { sources }
  }

  private async compareSource(skill: MarketSkill): Promise<LocalSkillSource | null> {
    try {
      const state = await this.sourceState(skill)
      if (state === 'none') return null
      if (state === 'missing') return { state: 'missing' }
      const source = await this.readSource(skill)
      return { state: (await this.matches(skill, source)) ? 'same' : 'changed' }
    } catch (error) {
      const problem = (error as Error).message
      // What was added passed the checks, so a folder that no longer does has changed since.
      return error instanceof HostError
        ? { state: 'changed', problem }
        : { state: 'unreadable', problem }
    }
  }

  /**
   * Brings skills in line with their local sources, one after another: a failure keeps that
   * skill as it was and the rest go on. One whose source asks for tools the kept copy does not
   * waits for the user, who confirms the very content they were asked about by its digest.
   */
  async syncLocalSkills(
    items: readonly LocalSkillSyncItem[],
    save?: SaveSkill,
  ): Promise<LocalSkillSyncResult[]> {
    const results: LocalSkillSyncResult[] = []
    for (const item of items) {
      try {
        results.push(await this.changeSkill(item.id, () => this.syncLocalSkill(item, save)))
      } catch (error) {
        results.push({ id: item.id, status: 'failed', reason: (error as Error).message })
      }
    }
    return results
  }

  private async syncLocalSkill(
    { id, confirmed }: LocalSkillSyncItem,
    save?: SaveSkill,
  ): Promise<LocalSkillSyncResult> {
    const current = this.deps.settings().find((skill) => skill.id === id)
    if (!current) throw new HostError('not_found', t('marketSkills.noSuchSkill', { name: id }))
    const state = await this.sourceState(current)
    if (state !== 'there') {
      throw new HostError('not_found', t('marketSkills.sourceMissing', { folder: current.origin }))
    }
    const source = await this.readSource(current)
    if (await this.matches(current, source)) return { id, status: 'same' }
    if (confirmed !== source.digest) {
      const text = await readText(path.join(this.managedSkillDir(current), SKILL_FILE))
      const had = new Set(text === null ? [] : allowedTools(text))
      const tools = allowedTools(source.text).filter((tool) => !had.has(tool))
      if (tools.length > 0) return { id, status: 'confirm', tools, digest: source.digest }
    }
    await this.replaceCopy(current, source, save)
    return { id, status: 'synced' }
  }

  /**
   * Writes a source's files as a new copy of the skill and points the settings at it. Saving them
   * is the one step that switches: until then, and when anything fails or the host stops, the copy
   * before is the skill's, and a sync of the store clears the new one after the grace. Sessions
   * keep reading the folder they were handed. Run inside `changeSkill`.
   */
  private async replaceCopy(
    current: MarketSkill,
    source: SourceRead,
    save?: SaveSkill,
  ): Promise<MarketSkill> {
    const digest = source.digest.slice(0, COPY_DIGEST)
    const next: MarketSkill = {
      ...current,
      ...shownName(source.info),
      description: source.info.description,
      copy: `${digest}${randomBytes(COPY_RANDOM_BYTES).toString('hex')}`,
    }
    if (source.info.displayName === null) delete next.displayName
    const partial = path.join(this.store, `${PARTIAL}${randomUUID()}`)
    try {
      await writeFiles(
        path.join(partial, current.name),
        filesNamed(source.files, source.info, current.name),
      )
      // Files saved one by one while they were read could make a mix no version of the source had.
      if (filesDigest(await readFolder(current.origin)) !== source.digest) {
        throw new HostError('conflict', t('marketSkills.sourceMoving', { folder: current.origin }))
      }
      await renameWithRetry(partial, path.join(this.store, keptFolder(next)))
    } catch (error) {
      await rm(partial, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    // The user may have changed who gets it, or removed it, while the files were read.
    const latest = this.deps.settings().find((skill) => skill.id === current.id)
    if (save && !latest) {
      throw new HostError('not_found', t('marketSkills.noSuchSkill', { name: current.name }))
    }
    const saved = latest ? servedAs(next, latest) : next
    // Known before the settings name it, so no session that starts in between goes without it.
    this.present.add(keptFolder(saved))
    await save?.(saved)
    return saved
  }

  /**
   * 将外部 Agent 目录中发现的技能（如 `~/.claude/skills`、`~/.agents/skills`）一键复制到 Kettu 托管库。
   * 支持冲突预检（check）、覆盖已有（replace）与改名导入（rename）。
   * `newName` names a skill no name could be made for, and the copy a rename leaves.
   */
  async importExternalSkill(
    params: {
      path: string
      agents?: 'all' | AgentId[]
      conflict?: ExternalSkillConflictStrategy
      newName?: string
    },
    save?: SaveSkill,
  ): Promise<ExternalSkillImportResult> {
    const local = await this.readLocalSkill(params.path)
    const { folder, origin, files, text: rawMd, info, copy } = local
    const { newName } = params
    if (newName !== undefined && skillNameProblem(newName) !== null) {
      throw new HostError('invalid_params', t('marketSkills.badName', { name: newName }))
    }
    const incoming = { ...info, name: info.name ?? newName ?? needsName(info) }
    const strategy: ExternalSkillConflictStrategy = params.conflict ?? 'check'
    const kept = this.deps.settings()
    const existing = kept.find((skill) => skill.name === incoming.name) ?? null

    if (existing && strategy === 'check') {
      const existingMd =
        (await readText(path.join(this.managedSkillDir(existing), SKILL_FILE))) ?? ''
      return {
        status: 'conflict',
        existing: {
          id: existing.id,
          name: existing.name,
          description: existing.description,
          origin: existing.origin,
          skillMd: existingMd,
        },
        incoming: {
          name: incoming.name,
          description: incoming.description,
          path: folder,
          skillMd: rawMd,
        },
      }
    }

    if (existing && strategy === 'replace') {
      const skill: MarketSkill = {
        id: existing.id,
        name: incoming.name,
        ...shownName(info),
        description: incoming.description,
        source: 'local',
        origin,
        version: null,
        agents: params.agents ?? existing.agents,
        on: true,
        ...(existing.projects ? { projects: existing.projects } : {}),
      }
      await this.keep(existing.id, incoming.name, filesNamed(files, info, incoming.name), {
        save: () => save?.(skill),
      })
      if (copy) await this.copies.installed(copy)
      return { status: 'imported', replacedId: existing.id, skill }
    }

    // 无冲突或采用 rename 策略：生成最终技能名，并同步改写 SKILL.md 的 name 字段。
    let targetName = incoming.name
    if (strategy === 'rename') {
      // A name given because the skill had none may be the very one that is taken.
      targetName =
        info.name !== null && newName !== undefined ? newName : uniqueSkillName(incoming.name, kept)
    }
    const finalFiles = filesNamed(files, info, targetName)
    const skill: MarketSkill = {
      id: `local:${randomUUID()}`,
      name: targetName,
      ...shownName(info),
      description: incoming.description,
      source: 'local',
      origin,
      version: null,
      agents: params.agents ?? 'all',
      on: true,
    }
    await this.keep(skill.id, targetName, finalFiles, { save: () => save?.(skill) })
    if (copy) await this.copies.installed(copy)
    return { status: 'imported', skill }
  }

  /**
   * 批量检查已安装托管技能的上游更新（catalog / github / kettu）。
   */
  async checkSkillUpdates(ids?: readonly string[]): Promise<SkillUpdatesResult> {
    const kept = this.deps.settings()
    const wanted = ids?.length ? kept.filter((skill) => ids.includes(skill.id)) : [...kept]
    const updates: Record<string, SkillUpdateInfo> = {}
    // 同一仓库只请求一次 GitHub HEAD，避免触发 API 限流。
    const repoHeads = new Map<string, Promise<{ commit: string | null; error?: string }>>()
    const headFor = (owner: string, repo: string, branch: string) => {
      const key = `${owner}/${repo}@${branch}`
      let task = repoHeads.get(key)
      if (!task) {
        task = branchHead({ owner, repo, branch }, this.deps.fetch)
          .then((answer) =>
            answer.kind === 'commit'
              ? { commit: answer.commit }
              : { commit: null, error: answer.reason },
          )
          .catch((error: unknown) => ({ commit: null, error: (error as Error).message }))
        repoHeads.set(key, task)
      }
      return task
    }

    // A repository of the catalog is checked by its tarball's ETag, which costs no API request; one
    // read by folder costs one, so it is not asked again within the hour.
    const catalogHeads = new Map<string, Promise<{ commit: string | null; error?: string }>>()
    const catalogHeadFor = (spec: SkillRepositorySpec) => {
      const id = repositoryId(spec)
      let task = catalogHeads.get(id)
      if (!task) {
        task = this.load().then(async (kept) => {
          const checked = kept.repositories[id]?.fetchedAt ?? 0
          const refresh = !spec.byFolder || this.now() - checked >= FOLDER_CHECK_MS
          await this.readRepository(spec, refresh, false)
          const error = this.failures.get(id)
          if (error !== undefined) return { commit: null, error }
          return { commit: (await this.load()).repositories[id]?.commit ?? null }
        })
        catalogHeads.set(id, task)
      }
      return task
    }

    await Promise.all(
      wanted.map(async (skill) => {
        if (skill.source === 'catalog') {
          const parsed = catalogSkillId(skill.id)
          const spec = parsed
            ? this.specs.find((item) => repositoryId(item) === parsed.repository)
            : undefined
          if (!spec) {
            updates[skill.id] = {
              id: skill.id,
              current: skill.version,
              latest: null,
              hasUpdate: false,
            }
            return
          }
          const head = await catalogHeadFor(spec)
          const copy = (await this.load()).repositories[parsed!.repository]
          // One that grew over the limits stays at the version it has.
          const over = copy?.skills.find((item) => item.name === parsed!.name)?.over
          const error = head.error ?? (over && translate(limitMessage(over, limitsOf(spec))))
          updates[skill.id] = {
            id: skill.id,
            current: skill.version,
            latest: head.commit,
            hasUpdate:
              !over &&
              head.commit !== null &&
              skill.version !== null &&
              head.commit !== skill.version,
            ...(error ? { error } : {}),
          }
          return
        }
        if (skill.source === 'github') {
          const source = githubSource(skill.origin)
          if (!source) {
            updates[skill.id] = {
              id: skill.id,
              current: skill.version,
              latest: null,
              hasUpdate: false,
            }
            return
          }
          const head = await headFor(source.owner, source.repo, source.ref ?? DEFAULT_GITHUB_REF)
          updates[skill.id] = {
            id: skill.id,
            current: skill.version,
            latest: head.commit,
            hasUpdate:
              head.commit !== null && skill.version !== null && head.commit !== skill.version,
            ...(head.error ? { error: head.error } : {}),
          }
          return
        }
        if (skill.source === 'kettu') {
          const listingId = listingIdOf(skill.id)
          if (!listingId || !this.deps.kettuLatestVersion) {
            updates[skill.id] = {
              id: skill.id,
              current: skill.version,
              latest: null,
              hasUpdate: false,
            }
            return
          }
          try {
            const latest = await this.deps.kettuLatestVersion(listingId)
            updates[skill.id] = {
              id: skill.id,
              current: skill.version,
              latest,
              hasUpdate: latest !== null && skill.version !== null && latest !== skill.version,
            }
          } catch (error) {
            updates[skill.id] = {
              id: skill.id,
              current: skill.version,
              latest: null,
              hasUpdate: false,
              error: (error as Error).message,
            }
          }
          return
        }
        updates[skill.id] = {
          id: skill.id,
          current: skill.version,
          latest: null,
          hasUpdate: false,
        }
      }),
    )
    return { updates }
  }

  /** One repository of the catalog, read as `skills` reads each. */
  async repository(id: string, refresh = false): Promise<MarketSkillRepository> {
    const spec = this.specs.find((item) => repositoryId(item) === id)
    if (!spec) throw new HostError('not_found', t('marketSkills.notInCatalog', { id }))
    const state = await this.readRepository(spec, refresh, false)
    const kept = await this.load()
    return { repository: this.repositoryOf(spec, state), skills: this.catalogOf(spec, kept, state) }
  }

  private repositoryOf(spec: SkillRepositorySpec, state: CopyState): SkillRepository {
    const id = repositoryId(spec)
    return {
      id,
      publisher: spec.publisher,
      trust: spec.trust,
      category: spec.category,
      url: repositoryUrl(spec),
      read: state.read,
      error: this.failures.get(id) ?? null,
      ...(this.retries.has(id) && { retryAt: this.retries.get(id)! }),
      ...(state.stale && { stale: true }),
    }
  }

  private catalogOf(
    spec: SkillRepositorySpec,
    kept: SkillsCatalogFile,
    state: CopyState,
  ): CatalogSkill[] {
    const copy = kept.repositories[repositoryId(spec)]
    if (!copy || !state.read) return []
    return copy.skills.map((skill) => ({
      id: `${repositoryId(spec)}:${skill.name}`,
      name: skill.name,
      description: skill.description,
      publisher: spec.publisher,
      official: spec.trust === 'official',
      trust: spec.trust,
      category: inferSkillCategory(skill.name, skill.description, spec.category),
      repository: repositoryUrl(spec),
      path: skill.path,
      version: copy.commit,
      license: skill.license,
      allowedTools: skill.allowedTools,
      ...(skill.over && { blocked: translate(limitMessage(skill.over, limitsOf(spec))) }),
      ...(skill.size && { size: skill.size }),
    }))
  }

  /**
   * Copies a skill's files onto the host and returns the entry the settings then keep. One they
   * keep already is an update, which `save` stores with its agents, projects and switch as they are.
   */
  async add(source: SkillSource, save?: SaveSkill): Promise<MarketSkill> {
    if (source.kind === 'catalog') return this.addFromCatalog(source.id, save)
    if (source.kind === 'github') return this.addFromGithub(source.url, save)
    if (source.kind === 'kettu') return this.addFromKettu(source.id, save)
    return this.addFromFolder(source.path)
  }

  /**
   * Copies a skill a plugin brings onto the host, by the id the settings then keep it under;
   * refused when another skill Kettu keeps has its name.
   */
  async keepFiles(id: string, name: string, files: SkillFiles): Promise<void> {
    skillInfo(skillText(files), name)
    await this.keep(id, name, files)
  }

  /** The skill folders the agent gets, each holding one skill, in the settings' order. */
  roots(agentId: AgentId, reach: SkillReach = {}): string[] {
    return this.deps
      .settings()
      .filter((skill) => this.gives(skill, agentId, reach))
      .map((skill) => this.hand(skill))
  }

  /** Whether a session gets a skill whose files are here, without a step's own. */
  private gives(skill: MarketSkill, agentId: AgentId, { carry, project }: SkillReach): boolean {
    return (
      carriesTool('skill', skill, carry ?? null, agentId, project) &&
      this.present.has(keptFolder(skill))
    )
  }

  /** The names of the skills a session goes without only because of its project. */
  leftOut(agentId: AgentId, { step = [], carry = null, project }: SkillReach): string[] {
    return this.deps
      .settings()
      .filter(
        (skill) =>
          carriesTool('skill', skill, carry, agentId) &&
          !carriesTool('skill', skill, carry, agentId, project) &&
          !step.includes(skill.name) &&
          !step.includes(skill.id),
      )
      .map((skill) => skill.name)
  }

  /** The folder of a skill for an agent to read, kept from then on until the next start. */
  private hand(skill: MarketSkill): string {
    const folder = keptFolder(skill)
    this.handed.add(folder)
    return path.join(this.store, folder)
  }

  /** Kettu's own skill roots, for an agent that reaches Kettu's server. */
  private kettuRoots(): string[] {
    const flags = this.deps.ownSkills?.()
    if (!flags || kettuSkills(flags).length === 0) return []
    const root = kettuSkillRoot(this.kettuRoot, flags)
    this.handedOwn.add(path.basename(root))
    return [root]
  }

  /** The folder of each of Kettu's own skills, for a plugin to link. */
  private kettuDirs(flags: GuideFlags): [string, string][] {
    const dirs = [...kettuSkillDirs(this.kettuRoot, flags)]
    if (dirs.length === 0) return []
    this.handedOwn.add(path.basename(kettuSkillRoot(this.kettuRoot, flags)))
    return dirs
  }

  /** Whether the agent loads skill folders itself, Kettu's own skills among them. */
  loadsSkills(agentId: AgentId): boolean {
    return skillRoute(agentId) === 'folder'
  }

  /**
   * The skills a session of the agent reads with Kettu's skill tools; null for an agent that loads
   * skill folders itself.
   */
  sessionSkills(agentId: AgentId, reach: SkillReach = {}): SessionSkill[] | null {
    if (skillRoute(agentId) === 'folder') return null
    const given = this.deps.settings().filter((skill) => this.gives(skill, agentId, reach))
    return [...given, ...this.stepSkills(agentId, reach)].map((skill) => ({
      name: skill.name,
      description: skill.description,
      dir: path.join(this.hand(skill), skill.name),
    }))
  }

  /**
   * 返回所有已启用且已落盘的用户安装技能，供外部 MCP 客户端读取。外部客户端不属于任何项目，
   * 因此仅限指定项目的技能不会提供给它们。
   */
  externalSkills(): SessionSkill[] {
    return this.deps
      .settings()
      .filter(
        (skill) =>
          skill.on &&
          !isForChosenBots(skill) &&
          servedInProject(skill.projects, '') &&
          this.present.has(keptFolder(skill)),
      )
      .map((skill) => ({
        name: skill.name,
        description: skill.description,
        dir: path.join(this.hand(skill), skill.name),
      }))
  }

  /**
   * What an attach of the agent's session gets: skill folders for Codex and Pi, a plugin for
   * Claude Code; with Kettu's own skills when `kettu`, the session reaching Kettu's server. Waits
   * for a sync under way, so the first sessions after a start get what it writes.
   */
  async sessionOptions(
    agentId: AgentId,
    kettu: boolean,
    reach: SkillReach = {},
  ): Promise<Pick<SessionOptions, 'skillRoots' | 'localPlugins'>> {
    await this.syncing
    const harness = harnessOf(agentId)
    const added = this.stepSkills(agentId, reach)
    if (harness === 'codex' || harness === 'pi') {
      return {
        skillRoots: [
          ...(kettu ? this.kettuRoots() : []),
          ...this.roots(agentId, reach),
          ...added.map((skill) => this.hand(skill)),
        ],
      }
    }
    if (harness === 'claude-code') {
      // An agent added since the last sync, as one found on a first start is.
      if (!this.written.has(agentId)) await this.queued(() => this.writePlugins(agentId))
      // The agent's own plugin holds what every project gets together.
      const split = !!reach.carry || this.leftOut(agentId, { ...reach, step: [] }).length > 0
      if (split || added.length > 0) {
        const plugin = await this.sessionPlugin(agentId, kettu, added, reach, split)
        if (plugin) {
          this.handed.add(path.basename(plugin))
          return { localPlugins: [plugin] }
        }
        // It would bring skills this Bot may not carry, or this project is not to get.
        if (split) return {}
      }
      const plugin = (kettu ? this.kettuPlugins : this.plugins).get(agentId)
      if (plugin) {
        this.handed.add(path.basename(plugin))
        // The plugin links these folders.
        this.roots(agentId)
      }
      return plugin ? { localPlugins: [plugin] } : {}
    }
    return {}
  }

  /** The skills a step names that are on and on disk, and that the session does not get anyway. */
  private stepSkills(agentId: AgentId, reach: SkillReach): MarketSkill[] {
    const { step = [] } = reach
    if (step.length === 0) return []
    return this.deps
      .settings()
      .filter(
        (skill) =>
          skill.on &&
          (step.includes(skill.name) || step.includes(skill.id)) &&
          this.present.has(keptFolder(skill)) &&
          !this.gives(skill, agentId, reach),
      )
  }

  /**
   * Claude Code's plugin for one session: the skills it gets, Kettu's first when `kettu`, and the
   * step's. `split` when not every session of the agent gets the same, for its Bot or project. Its
   * folder is named by what sets it apart, so sessions that get the same share it and a list that
   * changes never touches the links of a running session.
   */
  private async sessionPlugin(
    agentId: AgentId,
    kettu: boolean,
    added: readonly MarketSkill[],
    reach: SkillReach,
    split: boolean,
  ): Promise<string | null> {
    const ids = new Set(added.map((skill) => skill.id))
    const given = this.deps
      .settings()
      .filter((skill) => this.gives(skill, agentId, reach) || ids.has(skill.id))
    const key = createHash('sha256')
      .update(
        JSON.stringify([kettu, [...ids].sort(), ...(split ? [given.map((s) => s.id).sort()] : [])]),
      )
      .digest('hex')
      .slice(0, 12)
    const kind = reach.carry ? 'bot' : split ? 'project' : 'step'
    const folder = path.join(
      this.root,
      'claude',
      `${skillFolder(agentId)}-${kind}-${key}${this.copiesKey()}`,
    )
    const made = new Map<AgentId, string>()
    this.handed.add(path.basename(folder))
    await this.queued(async () => {
      const market: [string, string][] = []
      for (const skill of given) {
        market.push([skill.name, path.join(this.hand(skill), skill.name)])
      }
      const own = kettu ? this.deps.ownSkills?.() : undefined
      const first = own ? this.kettuDirs(own) : []
      try {
        await this.writeClaudePlugin(made, agentId, folder, linkNames(first, market))
      } catch (error) {
        this.deps.log('warn', `Could not write a session's skills: ${(error as Error).message}`)
      }
    })
    return made.get(agentId) ?? null
  }

  /**
   * OpenCode's environment as its process starts, with the agent's skill folders: one process
   * serves every project, so it gets the skills of all of them.
   */
  launchEnv(agentId: AgentId, env: Env): Env {
    if (harnessOf(agentId) !== 'opencode') return env
    const own = this.deps.kettuOn?.(agentId) ? this.kettuRoots() : []
    return opencodeEnv(env, [...own, ...this.roots(agentId)], this.deps.log)
  }

  /**
   * Brings the disk in line with the settings: Kettu's own skills are written for this version,
   * the folders of skills that left the settings go after the grace, and each Claude Code agent's
   * plugins link the skills it gets. One sync runs at a time.
   */
  sync(): Promise<void> {
    return this.queued(() => this.syncNow())
  }

  private queued(run: () => Promise<void>): Promise<void> {
    this.syncing = this.syncing.then(run, run)
    return this.syncing
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.deps.file.flush(),
      this.rollbackFile.flush(),
      // Runs only as the host stops, when nobody is left to install from a copy.
      this.copies.clear(),
    ])
  }

  /** Recent skill updates within `windowMs` whose rollback backup is still on disk. */
  async recentUpdates(windowMs = RECENT_UPDATE_WINDOW_MS): Promise<SkillRecentUpdate[]> {
    const installed = new Map(this.deps.settings().map((skill) => [skill.id, skill]))
    const data = await this.loadRollbacks()
    const now = this.now()
    const out: SkillRecentUpdate[] = []
    for (const entry of Object.values(data.entries)) {
      const current = installed.get(entry.id)
      if (!current) continue
      const age = now - entry.updatedAt
      if (age < -60_000 || age > windowMs) continue
      const backupDir = path.join(this.rollbackStore, entry.dir)
      const exists = await stat(backupDir).catch(() => null)
      if (!exists?.isDirectory()) continue
      out.push({
        id: entry.id,
        name: current.name,
        fromVersion: entry.previous.version,
        toVersion: entry.toVersion ?? current.version,
        updatedAt: entry.updatedAt,
        ...(entry.automatic ? { automatic: true } : {}),
      })
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** Notes the skills that left the settings since the last sync, and forgets the old ones. */
  private noteRemoved(settings: readonly MarketSkill[], now: number): void {
    const ids = new Set(settings.map((skill) => skill.id))
    if (this.known) {
      for (const [id, skill] of this.known) {
        if (!ids.has(id)) this.removed.set(id, { skill, at: now })
      }
    }
    for (const [id, entry] of this.removed) {
      if (ids.has(id) || now - entry.at >= PRUNE_GRACE_MS) this.removed.delete(id)
    }
    this.known = new Map(settings.map((skill) => [skill.id, skill]))
  }

  /**
   * The entry of a skill removed within the grace whose files are still kept, for the settings to
   * take back as it was; refused once they are gone or another kept skill took its name.
   */
  async restoreRemoved(id: string): Promise<MarketSkill> {
    await this.syncing
    const entry = this.removed.get(id)
    const folder = path.join(this.store, keptFolder(entry?.skill ?? { id }))
    if (
      !entry ||
      this.now() - entry.at >= PRUNE_GRACE_MS ||
      !(await stat(folder).catch(() => null))?.isDirectory()
    ) {
      throw new HostError('not_found', t('marketSkills.noRestore'))
    }
    this.checkName(id, entry.skill.name)
    return entry.skill
  }

  /** Restores the previous version of a recently updated skill, on disk and through `save`. */
  rollBackSkill(id: string, save?: SaveSkill): Promise<MarketSkill> {
    return this.changeSkill(id, () => this.rollBackNow(id, save))
  }

  private async rollBackNow(id: string, save?: SaveSkill): Promise<MarketSkill> {
    const current = this.deps.settings().find((skill) => skill.id === id)
    if (!current) {
      throw new HostError('not_found', t('marketSkills.noSuchSkill', { name: id }))
    }
    const data = await this.loadRollbacks()
    const entry = data.entries[id]
    if (!entry) {
      throw new HostError('not_found', t('marketSkills.noSuchSkill', { name: id }))
    }
    this.checkName(id, entry.previous.name)
    const backupDir = path.join(this.rollbackStore, entry.dir)
    const backupStat = await stat(backupDir).catch(() => null)
    if (!backupStat?.isDirectory()) {
      delete data.entries[id]
      this.saveRollbacks(data)
      throw new HostError('not_found', t('marketSkills.noSuchSkill', { name: id }))
    }

    const dir = skillFolder(id)
    const target = path.join(this.store, dir)
    const staged = replacedPath(target)
    const restored = servedAs(entry.previous, current)
    await mkdir(this.store, { recursive: true })
    const hasCurrent = (await stat(target).catch(() => null))?.isDirectory() === true
    await this.moveFolders(
      id,
      current.name,
      [...(hasCurrent ? [{ from: target, to: staged }] : []), { from: backupDir, to: target }],
      async () => {
        await save?.(restored)
        delete data.entries[id]
        this.saveRollbacks(data)
      },
    )
    this.present.add(dir)
    await rm(staged, RM_ASIDE).catch(() => {})
    return restored
  }

  private recovered(): Promise<void> {
    if (this.deps.settingsUnread?.()) return Promise.resolve()
    const settle = async (): Promise<void> => {
      const kept = this.deps.settings().map((skill) => ({ ...skill, dir: keptFolder(skill) }))
      const { entries } = await this.loadRollbacks()
      await recoverSkillFolders(this.store, this.rollbackStore, kept, entries)
    }
    return (this.recovering ??= settle().catch((error: unknown) => {
      this.deps.log('warn', `Could not settle the skills' folders: ${logText(error)}`)
    }))
  }

  /** Runs a change to the skills' folders once those asked for before it are done. */
  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const next = this.changing.then(run)
    this.changing = next.catch(() => {})
    return next
  }

  /** Runs one change to a kept skill's folders, after undoing what a failed one left. */
  private changeSkill<T>(id: string, run: () => Promise<T>): Promise<T> {
    return this.inTurn(async () => {
      await this.recovered()
      const left = this.unrestored.get(id)
      if (left) {
        await this.putBack(left)
        this.unrestored.delete(id)
        for (const folder of left.folders) this.held.delete(folder)
      }
      return run()
    })
  }

  /**
   * Moves a skill's folders in order, then runs `commit`. When either fails the folders go back
   * before the error is thrown; the error says so when they could not.
   */
  private async moveFolders(
    id: string,
    name: string,
    moves: readonly FolderMove[],
    commit: () => Promise<void>,
  ): Promise<void> {
    const paths = moves.flatMap((move) => [move.from, move.to])
    for (const folder of paths) this.held.add(folder)
    const done: FolderMove[] = []
    try {
      for (const move of moves) {
        await renameWithRetry(move.from, move.to)
        done.push(move)
      }
      await commit()
    } catch (error) {
      const target = moves.at(-1)!.to
      const kept = done.find((move) => move.from === target)?.to ?? target
      const change = { name, moves: done, folders: paths, error: (error as Error).message, kept }
      this.unrestored.set(id, change)
      await this.putBack(change)
      this.unrestored.delete(id)
      throw error
    } finally {
      if (!this.unrestored.has(id)) for (const folder of paths) this.held.delete(folder)
    }
  }

  /** Undoes a failed change; what did not go back stays in it for the next try. */
  private async putBack({ name, moves, error, kept }: UnrestoredChange): Promise<void> {
    try {
      await undoMoves(moves)
    } catch (undoError) {
      this.deps.log('error', `Could not put back the skill ${name}: ${logText(undoError)}`)
      const reason = (undoError as Error).message
      throw new HostError(
        'internal',
        t('marketSkills.notPutBack', { name, error, reason, path: kept }),
      )
    }
  }

  /** Refuses a name another kept skill has, since an agent keeps only one of the two. */
  private checkName(id: string, name: string): void {
    const other = sameName(this.deps.settings(), id, name)
    if (other) {
      throw new HostError('conflict', t('marketSkills.nameTaken', { name, from: other.origin }))
    }
  }

  private async syncNow(): Promise<void> {
    const flags = this.deps.ownSkills?.()
    if (flags) {
      try {
        await writeKettuSkills(this.kettuRoot, flags, this.handedOwn)
      } catch (error) {
        this.deps.log('warn', `Could not write Kettu's own skills: ${(error as Error).message}`)
      }
    }
    try {
      await mkdir(this.store, { recursive: true })
      await this.recovered()
      const entries = await readdir(this.store, { withFileTypes: true })
      const folders = await Promise.all(
        entries
          .filter((entry) => entry.isDirectory())
          .map(async (entry) => ({
            name: entry.name,
            modifiedAt: (await stat(path.join(this.store, entry.name))).mtimeMs,
          })),
      )
      if (this.deps.settingsUnread?.()) {
        for (const agentId of this.deps.agents()) {
          if (harnessOf(agentId) === 'claude-code') await this.writeClaudePlugins(agentId)
        }
        return
      }
      const settings = this.deps.settings()
      const now = this.now()
      this.noteRemoved(settings, now)
      const kept = new Set(settings.map(keptFolder))
      const held = new Set([...this.removed.values()].map(({ skill }) => keptFolder(skill)))
      // What a sync replaced goes at once, unless a session may still read it.
      const roots = settings.map((skill) => skillFolder(skill.id))
      for (const name of this.handed) {
        if (roots.some((folder) => name === folder || name.startsWith(`${folder}-`))) held.add(name)
      }
      for (const name of prunable(folders, kept, now)) {
        if (held.has(name) || this.held.has(path.join(this.store, name))) continue
        // The copy before of a skill that is still there, which the next start settles.
        const of = replacedName(name)
        if (of !== null && (kept.has(of) || held.has(of))) continue
        await rm(path.join(this.store, name), { recursive: true, force: true })
      }
      this.present = new Set(
        folders
          .map((folder) => folder.name)
          .filter((name) => kept.has(name) && !name.startsWith(PARTIAL)),
      )
      await this.pruneRollbacks()
      for (const agentId of this.deps.agents()) {
        if (harnessOf(agentId) === 'claude-code') await this.writeClaudePlugins(agentId)
      }
      await this.prunePlugins()
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not bring the Marketplace's skills up to date: ${(error as Error).message}`,
      )
    }
  }

  /** The agent's plugins, written outside a sync; a failure leaves its sessions without them. */
  private async writePlugins(agentId: AgentId): Promise<void> {
    try {
      await this.writeClaudePlugins(agentId)
    } catch (error) {
      this.deps.log('warn', `Could not write ${agentId}'s skills: ${(error as Error).message}`)
    }
  }

  /**
   * Ends the name of a plugin's folder that links synced copies, so a sync writes a new plugin
   * and leaves the links of the one a running session loaded alone.
   */
  private copiesKey(): string {
    const copies = this.deps
      .settings()
      .flatMap((skill) => (skill.copy === undefined ? [] : [keptFolder(skill)]))
      .sort()
    if (copies.length === 0) return ''
    const digest = createHash('sha256').update(JSON.stringify(copies)).digest('hex')
    return `-v${digest.slice(0, 12)}`
  }

  /** Removes the plugins of earlier copies no session was handed since the host started. */
  private async prunePlugins(): Promise<void> {
    const root = path.join(this.root, 'claude')
    const current = this.copiesKey()
    for (const name of await readdir(root).catch(() => [])) {
      if (this.handed.has(name)) continue
      const match = COPIES_PLUGIN.exec(name)
      if (!SESSION_PLUGIN.test(name)) {
        if (!match || (current !== '' && match[0].startsWith(current))) continue
      }
      await rm(path.join(root, name), { recursive: true, force: true })
    }
  }

  /**
   * The agent's two plugins: one of the Marketplace's skills it gets, and one with Kettu's own
   * skills first, for a session that reaches Kettu's server. Both are named `kettu`.
   */
  private async writeClaudePlugins(agentId: AgentId): Promise<void> {
    const market: [string, string][] = []
    for (const skill of this.deps.settings()) {
      if (!skillFor(skill, agentId) || !this.present.has(keptFolder(skill))) continue
      market.push([skill.name, this.managedSkillDir(skill)])
    }
    const folder = path.join(this.root, 'claude', `${skillFolder(agentId)}${this.copiesKey()}`)
    await this.writeClaudePlugin(this.plugins, agentId, folder, linkNames([], market))
    const own = this.deps.ownSkills?.()
    const first = own ? this.kettuDirs(own) : []
    await this.writeClaudePlugin(
      this.kettuPlugins,
      agentId,
      `${folder}-kettu`,
      linkNames(first, market),
    )
    this.written.add(agentId)
  }

  /**
   * A plugin of skills: `.claude-plugin/plugin.json` and a link in `skills/` to each skill it
   * holds, junctions on Windows. None when it holds no skill.
   */
  private async writeClaudePlugin(
    plugins: Map<AgentId, string>,
    agentId: AgentId,
    folder: string,
    wanted: Map<string, string>,
  ): Promise<void> {
    if (wanted.size === 0) {
      plugins.delete(agentId)
      await rm(folder, { recursive: true, force: true })
      return
    }
    await mkdir(path.join(folder, '.claude-plugin'), { recursive: true })
    const manifest = `${JSON.stringify({ name: 'kettu', description: "Kettu's skills", version: '1.0.0' }, null, 2)}\n`
    await writeFile(path.join(folder, '.claude-plugin', 'plugin.json'), manifest)
    const links = path.join(folder, 'skills')
    await mkdir(links, { recursive: true })
    for (const entry of await readdir(links)) {
      const link = path.join(links, entry)
      const target = await readlink(link).catch(() => null)
      if (target !== null && wanted.get(entry) === target) {
        wanted.delete(entry)
        continue
      }
      await rm(link, { recursive: true, force: true })
    }
    for (const [name, target] of wanted) {
      await symlink(
        target,
        path.join(links, name),
        this.deps.platform === 'win32' ? 'junction' : 'dir',
      )
    }
    plugins.set(agentId, folder)
  }

  private async addFromCatalog(id: string, save?: SaveSkill): Promise<MarketSkill> {
    const parsed = catalogSkillId(id)
    const spec = parsed && this.specs.find((item) => repositoryId(item) === parsed.repository)
    if (!parsed || !spec) {
      throw new HostError('invalid_params', t('marketSkills.notInCatalog', { id }))
    }
    const state = await this.readRepository(spec, false, false)
    const copy = await this.wholeCopy(spec, parsed.name)
    const listed = state.read ? copy?.skills.find((skill) => skill.name === parsed.name) : undefined
    if (!copy?.dir || !listed) {
      const failure = this.failures.get(parsed.repository)
      throw new HostError(
        failure ? 'unavailable' : 'not_found',
        failure ?? t('marketSkills.noSuchSkill', { name: parsed.name }),
      )
    }
    if (listed.over) {
      throw new HostError('invalid_params', translate(limitMessage(listed.over, limitsOf(spec))))
    }
    const skill: MarketSkill = {
      id,
      name: listed.name,
      description: listed.description,
      source: 'catalog',
      origin: repositoryUrl(spec),
      version: copy.commit,
      agents: 'all',
      on: true,
    }
    if (spec.byFolder) {
      await this.addByFolder(spec, copy, skill, save)
      return skill
    }
    const files = await readFolder(path.join(this.catalogDir(spec, copy.dir), listed.name))
    // Refuses a copy that lost its SKILL.md.
    skillText(files)
    await this.keepAdded(skill, files, save)
    return skill
  }

  /** Completes the catalog's copy of a skill read by folder and keeps the skill from there. */
  private addByFolder(
    spec: SkillRepositorySpec,
    copy: RepositoryCopy,
    skill: MarketSkill,
    save?: SaveSkill,
  ): Promise<void> {
    const root = this.catalogDir(spec, copy.dir!)
    const dir = path.join(root, skill.name)
    return this.downloads.using(root, async () => {
      const abort = new AbortController()
      this.adding.set(dir, abort)
      const pending = await readPending(dir)
      try {
        await this.within(() => this.otherFiles(spec, copy, skill.name, true))
        abort.signal.throwIfAborted()
        const files = await folderList(dir, TREE_SKILL_LIMITS)
        if (!files.some((file) => file.path === SKILL_FILE)) {
          throw new HostError('invalid_params', t('marketSkills.noFile', { file: SKILL_FILE }))
        }
        await this.downloads.checkRoom(
          root,
          files.map((file) => file.size),
        )
        await this.keepAdded(skill, (to) => copyFolder(dir, to, files, abort.signal), save)
      } catch (error) {
        // What was downloaded for an install the user stopped goes too.
        if (abort.signal.aborted && Array.isArray(pending)) await this.downloads.reset(dir, pending)
        throw error
      } finally {
        if (this.adding.get(dir) === abort) this.adding.delete(dir)
      }
    })
  }

  private async addFromGithub(url: string, save?: SaveSkill): Promise<MarketSkill> {
    const source = githubSource(url)
    if (!source) {
      throw new HostError('invalid_params', t('marketSkills.needsGithub'))
    }
    const found = await this.within(() => this.findInGithub(source, url))
    if ('files' in found) return this.keepFromGithub(source, found, found.files, save)
    const { commit, folder, tree } = found
    const id = githubSkillId(source, folder)
    const download = { repository: source, commit, folder, files: tree, before: this.keptDir(id) }
    return this.within(() =>
      this.downloads.staged(download, async (dir) => {
        const data = await readFile(path.join(dir, SKILL_FILE))
        const { mode } = tree.find((file) => file.path === SKILL_FILE)!
        return this.keepFromGithub(source, found, [{ path: SKILL_FILE, data, mode }], save, dir)
      }),
    )
  }

  /**
   * Keeps a skill found on GitHub. Of one that was downloaded to `staged`, which is then moved,
   * `files` holds its SKILL.md alone.
   */
  private async keepFromGithub(
    source: GithubSource,
    { commit, folder }: FoundSkill,
    files: SkillFiles,
    save?: SaveSkill,
    staged?: string,
  ): Promise<MarketSkill> {
    const info = importedInfo(skillText(files), folder.split('/').pop() || source.repo)
    const { name } = info
    if (name === null) {
      throw new HostError('invalid_params', t('marketSkills.badName', { name: info.declared }))
    }
    const id = githubSkillId(source, folder)
    const nextVersion =
      commit ?? (source.ref && source.ref !== DEFAULT_GITHUB_REF ? source.ref : null)
    const skill: MarketSkill = {
      id,
      name,
      ...shownName(info),
      description: info.description,
      source: 'github',
      origin: githubOriginUrl(source, folder),
      version: nextVersion,
      agents: 'all',
      on: true,
    }
    const named = filesNamed(files, info, name)
    const move: WriteSkill = async (to) => {
      await mkdir(path.dirname(to), { recursive: true })
      await renameWithRetry(staged!, to)
      await writeFiles(to, named)
    }
    await this.keepAdded(skill, staged === undefined ? named : move, save)
    return skill
  }

  /** The folder of the skill as it is kept now, if it is. */
  private keptDir(id: string): string | undefined {
    const kept = this.deps.settings().find((skill) => skill.id === id)
    return kept && this.managedSkillDir(kept)
  }

  /** The one skill a GitHub address names, by folder when the repository's archive is too large. */
  private async findInGithub(source: GithubSource, url: string): Promise<FoundSkill> {
    const only = (archive: { files: readonly { path: string }[] }): string => {
      const dirs = skillDirs(archive, source.path)
      if (dirs.length === 0) {
        throw new HostError('not_found', t('marketSkills.noSkillFile', { file: SKILL_FILE, url }))
      }
      if (dirs.length > 1) {
        throw new HostError(
          'invalid_params',
          t('marketSkills.manySkills', { url, count: dirs.length }),
        )
      }
      return dirs[0]!
    }
    const id = `${source.owner}/${source.repo}`.toLowerCase()
    if (!this.oversized.has(id)) {
      try {
        const gz = await downloadTarball(tarballUrl(source), TAR_LIMITS, this.deps.fetch)
        const tarball = await readTarball(gz, TAR_LIMITS)
        const folder = only(tarball)
        return {
          commit: tarball.commit,
          folder,
          files: folderFiles(tarball, folder, SKILL_LIMITS),
        }
      } catch (error) {
        if (!archiveTooLarge(error)) throw error
        this.oversized.add(id)
      }
    }
    const commit = await commitAt(source, source.ref ?? DEFAULT_GITHUB_REF, this.deps.fetch)
    const tree = await treeAt(source, commit, this.deps.fetch)
    const folder = only(tree)
    return { commit, folder, tree: treeFolder(tree, folder, TREE_SKILL_LIMITS) }
  }

  /**
   * Reads what the catalog's copy lacks of a skill read by folder, at the copy's own commit, and
   * keeps it there. What came before a failure is kept too, with the list of all, so the next try
   * reads only the rest. `copied` when the files are then copied to where the skill is kept.
   */
  private async otherFiles(
    spec: SkillRepositorySpec,
    copy: RepositoryCopy,
    name: string,
    copied = false,
  ): Promise<void> {
    const listed = copy.skills.find((skill) => skill.name === name)
    if (!copy.dir || !copy.commit || !listed) return
    const { commit } = copy
    const root = this.catalogDir(spec, copy.dir)
    const dir = path.join(root, name)
    await this.downloads.using(root, async () => {
      const files = await readPending(dir)
      const under = this.completing.get(dir)
      if (under) return under.task
      if (!files) return
      if (files === 'damaged') {
        const failure = this.failures.get(repositoryId(spec))
        throw new HostError('unavailable', failure ?? `The list of ${name}'s files is damaged`)
      }
      const abort = new AbortController()
      const id = `${repositoryId(spec)}:${name}`
      const task = this.downloads
        .complete({
          repository: spec,
          commit,
          folder: listed.path,
          files,
          dir,
          before: this.keptDir(id),
          copied,
          stop: abort.signal,
          progress: (done, total) => this.deps.progress?.(id, done, total),
        })
        .finally(() => this.completing.delete(dir))
      this.completing.set(dir, { task, abort })
      // The install that asks for it may have been stopped while the list was read.
      const install = this.adding.get(dir)?.signal
      if (install?.aborted) abort.abort(install.reason)
      return task
    })
  }

  /** Stops the install of a catalog skill read by folder; nothing is installed then. */
  async cancelAdd(id: string): Promise<void> {
    const parsed = catalogSkillId(id)
    const spec = parsed && this.specs.find((item) => repositoryId(item) === parsed.repository)
    const copy = parsed && (await this.load()).repositories[parsed.repository]
    if (!spec || !copy?.dir) return
    const dir = path.join(this.catalogDir(spec, copy.dir), parsed.name)
    const reason = new HostError('unavailable', t('marketSkills.cancelled'), {
      reason: ADD_CANCELLED,
    })
    this.adding.get(dir)?.abort(reason)
    this.completing.get(dir)?.abort.abort(reason)
  }

  /** Nothing is written unless every file of the version matched what the service listed. */
  private async addFromKettu(listingId: string, save?: SaveSkill): Promise<MarketSkill> {
    const { listing, files } = await this.deps.kettu(listingId)
    const copied = files.map((file) => ({ ...file, mode: modeOf(file.data) }))
    const info = skillInfo(skillText(copied), listing.slug)
    const id = kettuId(listing.id)
    const skill: MarketSkill = {
      id,
      name: info.name,
      description: info.description,
      source: 'kettu',
      origin: `@${listing.handle}/${listing.slug}`,
      version: listing.version,
      agents: 'all',
      on: true,
    }
    await this.keepAdded(skill, copied, save)
    return skill
  }

  private async addFromFolder(input: string): Promise<MarketSkill> {
    const { origin, files, info, copy } = await this.readLocalSkill(input)
    const name = info.name ?? needsName(info)
    const id = `local:${randomUUID()}`
    await this.keep(id, name, filesNamed(files, info, name))
    if (copy) await this.copies.installed(copy)
    return {
      id,
      name,
      ...shownName(info),
      description: info.description,
      source: 'local',
      origin,
      version: null,
      agents: 'all',
      on: true,
    }
  }

  private keepAdded(
    skill: MarketSkill,
    files: SkillFiles | WriteSkill,
    save?: SaveSkill,
  ): Promise<void> {
    return this.keep(skill.id, skill.name, files, {
      nextVersion: skill.version,
      save: async () => {
        // A first install is saved by who asked for it, with the agents they chose.
        const current = this.deps.settings().find((item) => item.id === skill.id)
        if (current) await save?.(servedAs(skill, current))
      },
    })
  }

  /**
   * Writes a skill's files as `<store>/<folder of id>/<name>/`, in place of any copy before; none
   * when another skill Kettu keeps has its name, since an agent keeps only one of the two. The
   * copy before comes back when `save` fails.
   */
  private keep(
    id: string,
    name: string,
    files: SkillFiles | WriteSkill,
    options: KeepOptions = {},
  ): Promise<void> {
    return this.changeSkill(id, () => this.keepNow(id, name, files, options))
  }

  private async keepNow(
    id: string,
    name: string,
    files: SkillFiles | WriteSkill,
    { nextVersion, automatic, save }: KeepOptions,
  ): Promise<void> {
    this.checkName(id, name)
    const dir = skillFolder(id)
    const target = path.join(this.store, dir)
    const partial = path.join(this.store, `${PARTIAL}${randomUUID()}`)
    const existing = this.deps.settings().find((skill) => skill.id === id)
    const hasCurrent = (await stat(target).catch(() => null))?.isDirectory() === true
    const previous =
      existing && nextVersion !== undefined && existing.version !== nextVersion && hasCurrent
        ? { ...existing }
        : null
    const backupDir = path.join(this.rollbackStore, dir)
    const aside = replacedPath(previous ? backupDir : target)
    const data = previous ? await this.loadRollbacks() : null
    const moves: FolderMove[] = []
    if (previous) {
      // The backup of an earlier update makes room, and comes back if this one fails.
      if (await stat(backupDir).catch(() => null)) moves.push({ from: backupDir, to: aside })
      moves.push({ from: target, to: backupDir })
    } else if (hasCurrent) {
      moves.push({ from: target, to: aside })
    }
    moves.push({ from: partial, to: target })
    try {
      const folder = path.join(partial, name)
      await (typeof files === 'function' ? files(folder) : writeFiles(folder, files))
      if (previous) await mkdir(this.rollbackStore, { recursive: true })
      await this.moveFolders(id, existing?.name ?? name, moves, async () => {
        await save?.()
        if (!previous || !data) return
        data.entries[id] = {
          id,
          dir,
          previous,
          toVersion: nextVersion ?? null,
          updatedAt: this.now(),
          ...(automatic ? { automatic: true } : {}),
        }
        this.saveRollbacks(data)
      })
    } catch (error) {
      await rm(partial, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    this.present.add(dir)
    await rm(aside, RM_ASIDE).catch(() => {})
  }

  private async pruneRollbacks(): Promise<void> {
    const installedIds = new Set(this.deps.settings().map((skill) => skill.id))
    const data = await this.loadRollbacks()
    const now = this.now()
    let changed = false
    for (const [id, entry] of Object.entries(data.entries)) {
      if (this.held.has(path.join(this.rollbackStore, entry.dir))) continue
      if (!installedIds.has(id) || now - entry.updatedAt > ROLLBACK_RETENTION_MS) {
        delete data.entries[id]
        await rm(path.join(this.rollbackStore, entry.dir), { recursive: true, force: true }).catch(
          () => {},
        )
        changed = true
      }
    }
    if (changed) this.saveRollbacks(data)
    const dirs = await readdir(this.rollbackStore, { withFileTypes: true }).catch(() => [])
    for (const entry of dirs) {
      const folder = path.join(this.rollbackStore, entry.name)
      // Read anew each time: an update may have kept a backup since.
      const used = Object.values(data.entries).some((item) => item.dir === entry.name)
      if (!entry.isDirectory() || used || this.held.has(folder)) continue
      await rm(folder, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Runs a read of a repository, its failures given as the request's. */
  private async within<T>(run: () => T | Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof HostError) throw error
      throw new HostError('unavailable', (error as Error).message)
    }
  }

  /**
   * Reads a repository again when its copy is a day old or `refresh` asks; `cached` never reads.
   * One read of a repository runs at a time, and a failure is kept for its listing.
   */
  private async readRepository(
    spec: SkillRepositorySpec,
    refresh: boolean,
    cached: boolean,
  ): Promise<CopyState> {
    const id = repositoryId(spec)
    const copy = (await this.load()).repositories[id]
    const there = await this.hasCopy(spec, copy)
    const retryAt = this.retries.get(id)
    // Over GitHub's limit nothing is asked before it resets, unless the user does; then at once.
    if (!refresh && retryAt !== undefined && this.now() < retryAt) {
      return { read: there, stale: false }
    }
    const old =
      retryAt !== undefined ||
      !copy?.fetchedAt ||
      // What it says of the limits is from before they changed.
      (spec.byFolder === true && copy.naming !== namingOf(spec)) ||
      this.now() - copy.fetchedAt >= MARKET_KEPT_MS.skills
    if (cached || (there && !refresh && !old)) return { read: there, stale: there && old }
    let reading = this.reading.get(id)
    if (!reading) {
      reading = this.turn(() => this.readRepositoryNow(spec)).finally(() => this.reading.delete(id))
      this.reading.set(id, reading)
    }
    await reading
    return { read: await this.hasCopy(spec, (await this.load()).repositories[id]), stale: false }
  }

  /** The catalog's copy to take a skill from, read again first when the skill's list is damaged. */
  private async wholeCopy(
    spec: SkillRepositorySpec,
    name: string,
  ): Promise<RepositoryCopy | undefined> {
    const id = repositoryId(spec)
    const copy = (await this.load()).repositories[id]
    if (!copy?.dir) return copy
    if ((await readPending(path.join(this.catalogDir(spec, copy.dir), name))) !== 'damaged') {
      return copy
    }
    await this.readRepository(spec, true, false)
    return (await this.load()).repositories[id]
  }

  /** Whether no list of files in the copy is damaged; one that is leaves a warning. */
  private async listsWhole(spec: SkillRepositorySpec, copy: RepositoryCopy): Promise<boolean> {
    for (const { name } of spec.byFolder ? copy.skills : []) {
      const list = await readPending(path.join(this.catalogDir(spec, copy.dir!), name))
      if (list !== 'damaged') continue
      const skill = `${repositoryId(spec)}:${name}`
      this.deps.log('warn', `The list of files of ${skill} is damaged; reading it again`)
      return false
    }
    return true
  }

  private async hasCopy(spec: SkillRepositorySpec, copy: RepositoryCopy | undefined) {
    if (!copy?.dir) return false
    return (await stat(this.catalogDir(spec, copy.dir)).catch(() => null)) !== null
  }

  /** The repository's tarball read into its skills; null when it is still the one of the copy. */
  private async readArchive(
    spec: SkillRepositorySpec,
    copy: RepositoryCopy | null,
    before: NamesBefore,
  ): Promise<RepositoryRead | null> {
    const url = tarballUrl({ owner: spec.owner, repo: spec.repo, ref: spec.branch, path: '' })
    const fetched = await fetchTarball(url, TAR_LIMITS, copy?.etag ?? null, this.deps.fetch)
    if (!fetched) return null
    const tarball = await readTarball(fetched.gz, TAR_LIMITS)
    return {
      ...repositorySkills(tarball, spec, limitsOf(spec), before),
      commit: tarball.commit,
      etag: fetched.etag,
    }
  }

  /** The same from the repository's file tree; null when its branch is where the copy is. */
  private async readTree(
    spec: SkillRepositorySpec,
    copy: RepositoryCopy | null,
    before: NamesBefore,
  ): Promise<RepositoryRead | null> {
    const commit = await commitAt(spec, spec.branch, this.deps.fetch)
    if (copy?.commit === commit) return null
    const tree = await treeAt(spec, commit, this.deps.fetch)
    const read = await treeSkills(
      tree,
      spec,
      limitsOf(spec),
      (files) => filesAt(spec, commit, files, this.deps.fetch),
      before,
    )
    return { ...read, commit, etag: null }
  }

  /**
   * Reads the repository unless it is still what the copy came from; the skills are written beside
   * the copy before, which goes once they are in place and listed. The new ETag is kept with them
   * alone: a read that fails on the way leaves the copy and its ETag.
   */
  private async readRepositoryNow(spec: SkillRepositorySpec): Promise<void> {
    const id = repositoryId(spec)
    const copy = (await this.load()).repositories[id]
    const partial = this.catalogDir(spec, `${PARTIAL.slice(1)}${randomUUID()}`)
    try {
      const known =
        copy?.naming === namingOf(spec) &&
        (await this.hasCopy(spec, copy)) &&
        (await this.listsWhole(spec, copy))
          ? copy
          : null
      const before = new Map(copy?.skills.map((skill) => [skill.path, skill.name]))
      const answer = await (spec.byFolder
        ? this.readTree(spec, known, before)
        : this.readArchive(spec, known, before))
      if (!answer) {
        this.saveCopy(id, { ...copy!, fetchedAt: this.now() })
        this.failures.delete(id)
        this.retries.delete(id)
        return
      }
      const { skills, left, commit } = answer
      for (const skill of left) {
        this.deps.log('warn', `The skills catalog left out ${id}/${skill.path}: ${skill.reason}`)
      }
      for (const skill of skills) {
        const dir = path.join(partial, skill.entry.name)
        await writeFiles(dir, skill.files)
        if (skill.pending) await writePending(dir, skill.pending)
      }
      await mkdir(partial, { recursive: true })
      const name = commit ?? `at-${this.now()}`
      // The same commit read again goes beside the copy too, which is there until it is replaced.
      const taken = copy?.dir === name || this.downloads.inUse(this.catalogDir(spec, name))
      const dir = taken ? `${name}-${this.now()}` : name
      await rm(this.catalogDir(spec, dir), { recursive: true, force: true })
      await renameWithRetry(partial, this.catalogDir(spec, dir))
      this.saveCopy(id, {
        fetchedAt: this.now(),
        commit,
        etag: answer.etag,
        dir,
        skills: skills.map((skill) => skill.entry),
        naming: namingOf(spec),
      })
      this.failures.delete(id)
      this.retries.delete(id)
      if (copy?.dir) {
        await this.downloads.drop(this.catalogDir(spec, copy.dir))
      }
    } catch (error) {
      await rm(partial, { recursive: true, force: true })
      this.failures.set(id, (error as Error).message)
      if (error instanceof GithubLimitError) this.retries.set(id, error.until)
      else this.retries.delete(id)
      this.deps.log('warn', `The skills of ${id} are from before: ${logText(error)}`)
    }
  }

  private saveCopy(id: string, copy: RepositoryCopy): void {
    const kept = this.kept ?? { version: 2, repositories: {} }
    this.kept = { version: 2, repositories: { ...kept.repositories, [id]: copy } }
    this.deps.file.save(this.kept)
  }

  /** The skills each agent that is turned on has of its own, read only. */
  private async ownSkills(): Promise<AgentOwnSkill[]> {
    const lists = await Promise.all(
      this.deps.agents().map(async (agentId) => {
        try {
          return await this.ownSkillsOf(agentId)
        } catch (error) {
          this.deps.log(
            'warn',
            `Could not read ${agentId}'s own skills: ${(error as Error).message}`,
          )
          return []
        }
      }),
    )
    return lists.flat()
  }

  private async ownSkillsOf(agentId: AgentId): Promise<AgentOwnSkill[]> {
    const harness = harnessOf(agentId)
    const config = this.deps.configFolder(agentId)
    const { home } = this.deps
    const agents = path.join(home, '.agents', 'skills')
    const managedRoots = [this.store, this.kettuRoot].map((dir) => path.resolve(dir) + path.sep)
    const isManagedTarget = async (targetPath: string): Promise<boolean> => {
      const resolved = path.resolve(targetPath)
      if (managedRoots.some((dir) => resolved.startsWith(dir))) return true
      const real = await realpath(targetPath).catch(() => null)
      return real !== null && managedRoots.some((dir) => path.resolve(real).startsWith(dir))
    }
    switch (harness) {
      case 'codex': {
        const response = await this.deps.codexSkills(agentId)
        if (!response) return []
        const rawOwn = codexOwnSkills(response, agentId, (file) =>
          managedRoots.some((dir) => path.resolve(file).startsWith(dir)),
        )
        const checked = await Promise.all(
          rawOwn.map(async (item) => ((await isManagedTarget(item.path)) ? null : item)),
        )
        return checked.filter((item): item is AgentOwnSkill => item !== null)
      }
      case 'claude-code':
        return config
          ? readSkillFolders(agentId, [path.join(config, 'skills')], 1, isManagedTarget)
          : []
      case 'opencode':
      case 'deveco':
        return readSkillFolders(
          agentId,
          [
            ...(config ? [path.join(config, 'skills')] : []),
            path.join(home, '.claude', 'skills'),
            agents,
          ],
          1,
          isManagedTarget,
        )
      case 'pi':
        // Pi finds the folders with a SKILL.md at any depth under its own.
        return readSkillFolders(
          agentId,
          [...(config ? [path.join(config, 'skills')] : []), agents],
          3,
          isManagedTarget,
        )
      case 'zcode':
        return readSkillFolders(
          agentId,
          [
            ...(config ? [path.join(config, 'skills')] : []),
            path.join(home, '.zcode', 'skills'),
            agents,
          ],
          1,
          isManagedTarget,
        )
      case 'kiro':
      case 'trae':
        // Each reads its skills from its own folder, which KIRO_HOME or TRAE_HOME moves.
        return config
          ? readSkillFolders(agentId, [path.join(config, 'skills')], 1, isManagedTarget)
          : []
      default:
        return []
    }
  }

  private load(): Promise<SkillsCatalogFile> {
    if (this.kept) return Promise.resolve(this.kept)
    this.loading ??= this.deps.file.load().then(
      (file) => (this.kept = file),
      (error: unknown) => {
        this.deps.log('warn', `Could not read the skills catalog: ${(error as Error).message}`)
        return (this.kept = { version: 2, repositories: {} })
      },
    )
    return this.loading
  }
}

function skillText(files: SkillFiles): string {
  const file = files.find((item) => item.path === SKILL_FILE)
  if (!file) {
    throw new HostError('invalid_params', t('marketSkills.noFile', { file: SKILL_FILE }))
  }
  return file.data.subarray(0, SKILL_MD_BYTES).toString('utf8')
}

const MAX_TREE_FILES = 500

/** 若传入路径指向 SKILL.md 文件，则自动解析其父目录；校验目录必须存在。 */
async function resolveSkillFolder(inputPath: string): Promise<string> {
  const info = await stat(inputPath).catch(() => null)
  if (!info) {
    throw new HostError('not_found', t('marketSkills.notFolder', { folder: inputPath }))
  }
  if (info.isFile() && path.basename(inputPath) === SKILL_FILE) {
    return path.dirname(inputPath)
  }
  if (!info.isDirectory()) {
    throw new HostError('not_found', t('marketSkills.notFolder', { folder: inputPath }))
  }
  return inputPath
}

/**
 * Checks that `folder` holds a regular top-level SKILL.md before scanning its full file tree.
 * When missing, inspects immediate subfolders (and a nested `skills/` folder if present) so
 * choosing a parent skills folder gives a clear subfolder prompt instead of file-count errors.
 */
async function ensureSkillRoot(folder: string): Promise<void> {
  const entries = await readdir(folder, { withFileTypes: true })
  const skillEntry = entries.find((entry) => entry.name === SKILL_FILE)
  if (skillEntry) {
    const info = await lstat(path.join(folder, SKILL_FILE))
    if (info.isSymbolicLink()) {
      throw new HostError('invalid_params', t('marketSkills.link', { path: SKILL_FILE }))
    }
    if (info.isFile()) return
  }

  const countChildSkills = async (
    parent: string,
    parentEntries: typeof entries,
  ): Promise<number> => {
    let found = 0
    let scanned = 0
    for (const entry of parentEntries) {
      if (scanned >= MAX_CHILD_SKILL_SCAN) break
      if (entry.name.startsWith('.') || SKILL_IGNORED_DIRS.has(entry.name.toLowerCase())) continue
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      scanned++
      const childInfo = await stat(path.join(parent, entry.name, SKILL_FILE)).catch(() => null)
      if (childInfo?.isFile()) found++
    }
    return found
  }

  let childSkills = await countChildSkills(folder, entries)
  if (childSkills === 0) {
    const skillsSubdir = entries.find(
      (entry) =>
        entry.name.toLowerCase() === 'skills' && (entry.isDirectory() || entry.isSymbolicLink()),
    )
    if (skillsSubdir) {
      const subDirPath = path.join(folder, skillsSubdir.name)
      const subEntries = await readdir(subDirPath, { withFileTypes: true }).catch(() => [])
      childSkills = await countChildSkills(subDirPath, subEntries)
    }
  }

  if (childSkills > 0) {
    throw new HostError(
      'invalid_params',
      t('marketSkills.folderChildSkills', { folder, file: SKILL_FILE, count: childSkills }),
    )
  }

  throw new HostError(
    'invalid_params',
    t('marketSkills.folderNoSkillFile', { folder, file: SKILL_FILE }),
  )
}

/** 安全读取技能目录下的 SKILL.md 与文件清单，跳过符号链接并限制最大遍历文件数。 */
async function readSkillTree(folder: string): Promise<SkillFilesResult> {
  const root = path.resolve(folder)
  const skillMd = await readText(path.join(root, SKILL_FILE))
  if (skillMd === null) {
    throw new HostError(
      'invalid_params',
      t('marketSkills.folderNoSkillFile', { folder, file: SKILL_FILE }),
    )
  }
  const files: SkillFileEntry[] = []
  let truncated = false
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (files.length >= MAX_TREE_FILES) {
        truncated = true
        return
      }
      if (isIgnoredSkillEntry(entry)) continue
      if (entry.isSymbolicLink()) continue
      const full = path.resolve(dir, entry.name)
      if (!full.startsWith(rootPrefix)) continue
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(full, relative)
        continue
      }
      if (!entry.isFile()) continue
      const info = await lstat(full).catch(() => null)
      if (!info || info.isSymbolicLink() || !info.isFile()) continue
      files.push({ path: relative, size: info.size })
    }
  }
  await walk(root, '')
  files.sort((a, b) => a.path.localeCompare(b.path))
  const fields = frontmatter(skillMd)
  const name = (fields.name ?? path.basename(root)).trim() || path.basename(root)
  const description = (fields.description ?? '').replace(/\s+/g, ' ').trim()
  return {
    name,
    description,
    skillMd,
    files,
    ...(truncated ? { truncated: true } : {}),
  }
}

function needsName(info: ImportedSkillFields): never {
  throw new HostError('invalid_params', t('marketSkills.needsName', { name: info.declared }))
}

/** 生成不与托管库冲突的新技能名称，遵循 Agent Skills 命名规范。 */
function uniqueSkillName(base: string, kept: readonly MarketSkill[]): string {
  const taken = new Set(kept.map((skill) => skill.name))
  if (!taken.has(base)) return base
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`
    const candidate = `${base.slice(0, 64 - suffix.length).replace(/-+$/, '')}${suffix}`
    if (SKILL_NAME.test(candidate) && !taken.has(candidate)) return candidate
  }
  return `${base.slice(0, 55)}-${Date.now().toString(36).slice(-6)}`
}

/** Rewrites the frontmatter `name` field of `SKILL.md` so a renamed managed copy keeps its alias. */
function rewriteSkillName(files: SkillFiles, nextName: string): SkillFiles {
  return files.map((file) => {
    if (file.path !== SKILL_FILE) return file
    const text = file.data.toString('utf8')
    const match = /^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n(---|\.\.\.)\s*(\r?\n|$)/.exec(text)
    if (!match) {
      const updated = `---\nname: ${nextName}\n---\n\n${text}`
      return { ...file, data: Buffer.from(updated, 'utf8') }
    }
    const header = match[1]!
    const close = match[2]!
    const trailing = match[3]!
    const hasName = /^name\s*:/m.test(header)
    const nextHeader = hasName
      ? // With the indented lines a folded or literal name goes on in.
        header.replace(/^name\s*:.*(?:(?:\r?\n[ \t]*)*\r?\n[ \t]+\S.*)*$/m, `name: ${nextName}`)
      : `name: ${nextName}\n${header}`
    const updated = `---\n${nextHeader}\n${close}${trailing}${text.slice(match[0].length)}`
    return { ...file, data: Buffer.from(updated, 'utf8') }
  })
}

async function writeFiles(dir: string, files: SkillFiles): Promise<void> {
  const root = path.resolve(dir)
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep
  for (const file of files) {
    const target = path.resolve(root, ...file.path.split('/'))
    if (!target.startsWith(rootPrefix)) {
      throw new HostError('invalid_params', t('marketSkills.outside', { path: file.path }))
    }
    await mkdir(path.dirname(target), { recursive: true })
    // Scripts keep their run bit; nothing else of the archive's modes comes along.
    await writeFile(target, file.data, { mode: file.mode & 0o111 ? 0o755 : 0o644 })
  }
}

const TOP_OVERSIZED_FILES = 3
const BYTES_PER_MB = 1024 * 1024

function formatSkillBytes(bytes: number, minDisplayMb?: number): string {
  if (bytes >= BYTES_PER_MB) {
    const mb = bytes / BYTES_PER_MB
    const fixed = mb.toFixed(1)
    if (minDisplayMb !== undefined && Number(fixed) <= minDisplayMb) {
      return `${(Math.ceil(mb * 10) / 10).toFixed(1)} MB`
    }
    return `${fixed} MB`
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${bytes} B`
}

/** A local folder's files, skipping ignored entries, refusing links, and stopping at the limits. */
async function readFolder(root: string, limits = SKILL_LIMITS): Promise<SkillFiles> {
  const files: SkillFiles = []
  const sized: { path: string; bytes: number }[] = []
  let bytes = 0
  let totalBytes = 0
  let fileCount = 0
  let exceededBytes = false
  let truncated = false

  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (truncated) return
      if (isIgnoredSkillEntry(entry)) continue
      const full = path.join(dir, entry.name)
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isSymbolicLink()) {
        if (exceededBytes) continue
        throw new HostError('invalid_params', t('marketSkills.link', { path: relative }))
      }
      if (entry.isDirectory()) {
        await walk(full, relative)
        continue
      }
      if (!entry.isFile()) continue
      const info = await lstat(full)
      if (info.isSymbolicLink()) {
        if (exceededBytes) continue
        throw new HostError('invalid_params', t('marketSkills.link', { path: relative }))
      }
      if (!info.isFile()) continue
      if (fileCount >= limits.files) {
        if (exceededBytes) {
          truncated = true
          return
        }
        throw new HostError(
          'invalid_params',
          t('marketSkills.tooManyFiles', { count: limits.files }),
        )
      }
      fileCount++
      if (exceededBytes || bytes + info.size > limits.bytes) {
        if (!exceededBytes) {
          exceededBytes = true
          files.length = 0
        }
        totalBytes += info.size
        sized.push({ path: relative, bytes: info.size })
        continue
      }
      const data = await readFile(full)
      bytes += data.byteLength
      totalBytes += data.byteLength
      sized.push({ path: relative, bytes: data.byteLength })
      if (bytes > limits.bytes) {
        exceededBytes = true
        files.length = 0
        continue
      }
      files.push({ path: relative, data, mode: info.mode })
    }
  }
  await walk(root, '')
  if (exceededBytes) {
    const limitMb = limits.bytes / BYTES_PER_MB
    const largest = sized
      .filter((entry) => entry.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .slice(0, TOP_OVERSIZED_FILES)
      .map((entry) => `${entry.path} (${formatSkillBytes(entry.bytes)})`)
      .join(', ')
    const sizeText = `${formatSkillBytes(totalBytes, limitMb)}${truncated ? '+' : ''}`
    throw new HostError(
      'invalid_params',
      largest
        ? t('marketSkills.tooLargeDetail', { size: sizeText, mb: limitMb, files: largest })
        : t('marketSkills.tooLarge', { mb: limitMb }),
    )
  }
  return files
}

const runs = (mode: number): boolean => (mode & 0o111) !== 0

/** One digest of every file's path, run bit and content; nothing of when they were written. */
function filesDigest(files: SkillFiles): string {
  const hash = createHash('sha256')
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const { path: file, data, mode } of sorted) {
    hash.update(`${JSON.stringify([file, runs(mode), data.byteLength])}\n`).update(data)
  }
  return hash.digest('hex')
}

/** Whether a kept skill's folder holds exactly these files, ignored entries aside. */
async function holdsFiles(folder: string, files: SkillFiles): Promise<boolean> {
  const wanted = new Map(files.map((file) => [file.path, file]))
  const walk = async (dir: string, prefix: string): Promise<boolean> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (isIgnoredSkillEntry(entry)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!(await walk(full, `${prefix}${entry.name}/`))) return false
        continue
      }
      const file = wanted.get(`${prefix}${entry.name}`)
      if (!file || !entry.isFile()) return false
      const info = await lstat(full)
      if (info.size !== file.data.byteLength || runs(info.mode) !== runs(file.mode)) return false
      if (!file.data.equals(await readFile(full))) return false
      wanted.delete(file.path)
    }
    return true
  }
  // A copy that is gone holds none of them, so a sync brings it back.
  if (!(await stat(folder).catch(() => null))?.isDirectory()) return false
  return (await walk(folder, '')) && wanted.size === 0
}

/** The skills in `roots`, each a folder with a SKILL.md, found down to `depth` levels. */
async function readSkillFolders(
  agentId: AgentId,
  roots: readonly string[],
  depth: number,
  isManagedTarget?: (folder: string) => Promise<boolean>,
): Promise<AgentOwnSkill[]> {
  const out: AgentOwnSkill[] = []
  const seen = new Set<string>()
  const visit = async (dir: string, level: number): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.') || SKILL_IGNORED_DIRS.has(entry.name.toLowerCase())) continue
      const folder = path.join(dir, entry.name)
      // 跳过 Kettu 受管软链同步写入外部目录的软链，防止被 Found elsewhere 重复发现。
      if (entry.isSymbolicLink() && isManagedTarget && (await isManagedTarget(folder))) continue
      const file = path.join(folder, SKILL_FILE)
      const text = await readText(file)
      if (text !== null) {
        if (seen.has(folder)) continue
        seen.add(folder)
        const fields = frontmatter(text)
        out.push({
          agentId,
          name: (fields.name ?? entry.name).trim() || entry.name,
          description: (fields.description ?? '').replace(/\s+/g, ' ').trim(),
          path: file,
          enabled: true,
          plugin: null,
        })
      } else if (level < depth) {
        await visit(folder, level + 1)
      }
    }
  }
  for (const root of roots) await visit(root, 1)
  return out
}

/** The start of a file, which holds a SKILL.md's frontmatter; null when it is no file. */
async function readText(file: string): Promise<string | null> {
  let handle
  try {
    handle = await open(file, 'r')
    if (!(await handle.stat()).isFile()) return null
    const buffer = Buffer.alloc(SKILL_MD_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, SKILL_MD_BYTES, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

/**
 * The skills Codex has of its own: the user's, the admin's and its plugins', without Codex's
 * built-in ones and without those `isKettus` says Kettu hands it.
 */
function codexOwnSkills(
  response: SkillsListResponse,
  agentId: AgentId,
  isKettus: (path: string) => boolean,
): AgentOwnSkill[] {
  const seen = new Set<string>()
  return response.data
    .flatMap((entry) => entry.skills)
    .filter((skill) => skill.scope !== 'system' && !isKettus(skill.path))
    .filter((skill) => !seen.has(skill.path) && seen.add(skill.path))
    .map((skill) => ({
      agentId,
      name: skill.name,
      description: skill.shortDescription ?? skill.description,
      path: skill.path,
      enabled: skill.enabled,
      plugin: skill.pluginId ?? null,
    }))
}
