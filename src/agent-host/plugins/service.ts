// Kettu's plugins on the host: a package is inspected first, which reads it and runs nothing,
// and installed only once the user confirmed what the inspection showed. Each version lives in a
// folder of the plugin's own under the Marketplace's data; its skills and MCP servers go into
// the lists Kettu already keeps and its workflows into the workflow library, each marked with
// the plugin, and leave with it. Commands, roles, themes and templates are kept in the package
// and read from there. A script, its permissions and the views are kept and never run here: the
// plugin host runs a script, from what `scripts` lists.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isAgentId, type AgentId } from '@shared/agents'
import {
  withLocalAgents,
  type HostSyncInstalledPlugin,
  type HostSyncPluginItem,
} from '@shared/config-sync-bridge'
import type { CommunityListing } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { serverName, type MarketServer, type MarketSkill } from '@shared/marketplace'
import {
  checkSetting,
  effectiveSetting,
  pluginItemId,
  pluginStatusText,
  pluginText,
  pluginToolName,
  toolTrigger,
  type InstalledKettuPlugin,
  type PluginContents,
  type PluginHeldServer,
  type PluginPlan,
  type PluginResource,
  type PluginSettingValue,
  type PluginSkippedSkill,
  type PluginSource,
  type PluginTool,
} from '@shared/plugins'
import type { MemoryLayer } from '@shared/memory'
import {
  EXTERNAL_QUOTA_LIMITS,
  quotaSourceTrigger,
  type ExternalQuotaSourceState,
} from '@shared/external-quotas'
import {
  memoryBackendTrigger,
  pluginMemoryBackendId,
  type PluginMemoryBackendDecl,
  type PluginMemoryBackendInfo,
  type PluginMemoryBackendState,
} from '@shared/plugin-memory'
import type { InstalledQuotaSource } from '../plugin-runtime/quota-source'
import { PLUGIN_REMOTE_MESSAGE_EVENT } from '@shared/plugin-remote'
import {
  pluginSyncBackendId,
  syncBackendTrigger,
  type PluginSyncBackendDecl,
  type PluginSyncBackendInfo,
} from '@shared/plugin-sync'
import { linkTrigger, mentionTrigger, type PluginRefSource } from '@shared/plugin-refs'
import { channelTrigger, isPluginNoticeKind, type PluginNoticeKind } from '@shared/plugin-channels'
import {
  botChannelKey,
  botChannelTrigger,
  customUrlOrigin,
  type PluginBotChannelDecl,
} from '@shared/plugin-bot-channels'
import {
  actionTrigger,
  viewTrigger,
  type PluginActionDecl,
  type PluginViewDecl,
} from '@shared/plugin-views'
import { slotTrigger, type PluginSlotDecl } from '@shared/plugin-slots'
import type { Platform } from '@shared/platform'
import type { ListEdit } from '@shared/settings'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { pathKey } from '../paths'
import { modeOf, type DownloadedFile } from '../marketplace/community'
import {
  branchHead,
  downloadTarball,
  folderFiles,
  githubSource,
  readTarball,
  tarballUrl,
  type TarLimits,
} from '../marketplace/tarball'
import { renameWithRetry, type JsonFile, type LogFn } from '../storage'
import type { InstalledScript } from '../plugin-runtime/installed'
import { packagePath, refusal } from './manifest'
import { serverSpec, type PortableServer } from './mcp'
import {
  MANIFEST_FILE,
  PACKAGE_LIMITS,
  readPackage,
  readPackageFolder,
  type PackageFile,
  type PluginPackage,
} from './package'
import { fingerprintOf, RecallHold, type RecallSource } from './recall-hold'
import {
  emptyPluginsFile,
  parsePendingRemoval,
  sanitizePendingRemovals,
  type PluginAccessDigests,
  type PluginRecord,
  type PluginsFile,
} from './store'

const TAR_LIMITS: TarLimits = {
  downloadBytes: 64 * 1024 * 1024,
  unpackedBytes: 256 * 1024 * 1024,
  timeoutMs: 120_000,
}
/** How long an inspected package waits for Install, and how many wait at once. */
const PLAN_MS = 15 * 60_000
const MAX_PLANS = 4
const FIRST_CHECK_MS = 60_000
export const UPDATE_CHECK_MS = 6 * 60 * 60_000
const PARTIAL = '.partial-'
const RM_DIR = { recursive: true, force: true, maxRetries: 4, retryDelay: 50 } as const
const PENDING_REMOVAL_RETRY_MS = 5_000
const PENDING_REMOVAL_MAX_ATTEMPTS = 6
/** How long an uninstalled plugin's folder and secrets are kept so Undo can bring it back whole. */
export const UNINSTALL_UNDO_MS = 10 * 60_000
/** 触发 S6 安全门禁识别的原生二进制文件扩展名集合。 */
const NATIVE_BINARY_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.node',
])

/** 判定包内相对路径是否指向原生二进制文件。 */
function isNativeBinaryPackagePath(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 && NATIVE_BINARY_EXTENSIONS.has(lower.slice(dot))
}

/** 递归检测插件解包目录是否包含原生二进制文件（跳过符号链接）。 */
async function packageDirHasNativeBinary(dir: string, depth = 0): Promise<boolean> {
  if (depth > 12) return false
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (await packageDirHasNativeBinary(full, depth + 1)) return true
      continue
    }
    if (!entry.isFile()) continue
    const info = await lstat(full).catch(() => null)
    if (!info?.isFile()) continue
    if (isNativeBinaryPackagePath(entry.name)) return true
  }
  return false
}

/** 计算与主进程 `provider.ts` 对齐的非开发插件稳定同步标识。 */
function stablePluginSyncId(source: PluginSource): string | null {
  if (source.kind === 'local') return null
  if (source.kind === 'kettu') return `kettu:${source.id}`
  try {
    const parsed = new URL(source.url)
    parsed.username = ''
    parsed.password = ''
    return `github:${parsed.toString()}`
  } catch {
    return `github:${source.url}`
  }
}

/** The lists of the host's settings a plugin's skills and servers are kept in. */
export interface PluginSettings {
  skills: readonly MarketSkill[]
  servers: readonly MarketServer[]
}

/** Where a plugin's workflow came from, as the workflow library records it. */
export interface PluginWorkflowOrigin {
  kind: 'plugin'
  pluginId: string
  /** The workflow's name in the package. */
  name: string
  /** The plugin's title. */
  plugin: string
}

export interface PluginsDeps {
  userDataPath: string
  file: Pick<JsonFile<PluginsFile>, 'load' | 'save' | 'flush'>
  log: LogFn
  appVersion: string
  /** The lists as their owner holds them now. */
  settings(): Promise<PluginSettings>
  /** Edits the lists where their owner holds them; removes apply first. */
  editSettings(edit: {
    skills?: ListEdit<MarketSkill>
    servers?: ListEdit<MarketServer>
  }): Promise<void>
  /** Copies a skill's files into the skills Kettu keeps, in place of any copy before. */
  keepSkill(id: string, name: string, files: PackageFile[]): Promise<void>
  workflows: {
    /** Writes a plugin's workflow, unapproved unless its text is the one approved; gives its id. */
    install(text: string, origin: PluginWorkflowOrigin): Promise<string>
    /** Removes the plugin's workflows, but for those named in `keep`. */
    remove(pluginId: string, keep?: readonly string[]): Promise<void>
    /** A plugin was turned on or off, which its workflows follow. */
    changed(): void
  }
  /** A plugin listing of the Kettu Marketplace, its current version downloaded and checked. */
  kettu(id: string): Promise<{ listing: MarketListing; files: DownloadedFile[] }>
  listing(id: string): Promise<CommunityListing>
  /** Counts an install or update of a listing's version. */
  count?(id: string, version: string, reason: 'install' | 'update'): void
  changed(): void
  /** What a plugin's script is doing in the plugin host. */
  scriptState?(pluginId: string): 'idle' | 'active' | 'disabled'
  /** Why Kettu refuses a plugin's script something now, in the user's words. */
  heldBack?(pluginId: string): string | null
  /** The keys of a plugin's secrets that are set, from the key store; never their values. */
  secretsSet?(pluginId: string): string[]
  /**
   * A plugin was removed, so what it kept elsewhere goes: its storage, active memory routing and,
   * unless `keepSecrets` holds them for Undo, its secrets.
   */
  removed?(pluginId: string, options?: { keepSecrets?: boolean }): unknown
  /** An uninstalled plugin's Undo ran out, so the secrets kept for it go. */
  purged?(pluginId: string): unknown
  /** Returns memory layers currently routed to this plugin (for uninstall impact previews). */
  activeMemoryLayers?(pluginId: string): MemoryLayer[]
  /** A setting of a plugin was set, which its script is told of when it is loaded. */
  settingChanged?(pluginId: string, key: string): void | Promise<void>
  /** Whether low-risk unchanged-permission updates should auto-install; defaults to true. */
  autoUpdateSafeExtensions?(): boolean
  fetch?: typeof fetch
  now?: () => number
  platform?: Platform
  /** Removes a plugin directory recursively; defaults to `fs/promises` `rm` with retries. */
  removeDir?(dir: string): Promise<void>
  /** The recalls of malicious plugins, which installing and turning on ask first. */
  recalls?: RecallSource
}

/** A channel of a plugin that is on, with the notice kinds the user sends to it. */
export interface ChannelRoute {
  pluginId: string
  channel: string
  kinds: readonly PluginNoticeKind[]
  /** The permissions of the version in place, which say what a notice tells the script. */
  permissions: readonly string[]
}

/** A bidirectional Bot channel declared by an enabled plugin holding `bots.bridge`. */
export interface InstalledBotChannel {
  channelKey: string
  pluginId: string
  pluginName: string
  pluginTitle: string
  pluginIcon: string | null
  channel: PluginBotChannelDecl
  permissions: readonly string[]
  missingRequiredSettings: string[]
}

/** Installed memory backend declaration paired with its live host-evaluated readiness state. */
export interface InstalledMemoryBackend {
  pluginId: string
  decl: PluginMemoryBackendDecl
  state: PluginMemoryBackendState
  statusText: string | null
}

/** A tool of a plugin that is on, with the plugin it belongs to. */
export interface InstalledTool extends PluginTool {
  pluginId: string
  /** The plugin's name, which its tools are listed under. */
  pluginName: string
  /** The plugin's title, for what is shown. */
  plugin: string
  /** The agents the user gives the plugin's tools to. */
  agents: 'all' | AgentId[]
}

/** A source's package as fetched: nothing of it is written or has run. */
interface Fetched {
  pkg: PluginPackage
  revision: string | null
  origin: string | null
}

interface Plan extends Fetched {
  source: PluginSource
  at: number
}

/**
 * The plugin's skills whose name a skill Kettu keeps from elsewhere has, which are left out:
 * agents would keep only one of two skills of a name.
 */
function taken(
  id: string,
  own: readonly { name: string }[],
  kept: readonly MarketSkill[],
): PluginSkippedSkill[] {
  return own.flatMap((skill) => {
    const other = kept.find(
      (item) => item.name === skill.name && item.id !== pluginItemId(id, skill.name),
    )
    return other ? [{ name: skill.name, from: other.origin }] : []
  })
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`
}

/** Package-relative paths referenced by a stdio server's arguments (`./...` or `${PLUGIN_ROOT}/...`). */
function serverReferencedPaths(server: Extract<PortableServer, { type: 'stdio' }>): string[] {
  const paths = new Set<string>()
  const add = (candidate: string): void => {
    const resolved = packagePath(candidate)
    if (resolved !== null) paths.add(resolved)
  }
  for (const arg of server.args) {
    if (arg.startsWith('./')) {
      add(arg)
    } else if (arg.startsWith('${PLUGIN_ROOT}/')) {
      add(`./${arg.slice('${PLUGIN_ROOT}/'.length)}`)
    }
  }
  return [...paths].sort()
}

/**
 * Computes canonical SHA-256 digests of every MCP server definition (including `env`, `headers`,
 * `command`, `args`, `cwd`, `url`, and bundled executable/script file contents) and any Tier 3
 * `native` declaration or native binary files in the package.
 */
export function computePackageAccessDigests(pkg: PluginPackage): PluginAccessDigests {
  const fileHashes = new Map<string, string>()
  const hashFile = (relPath: string): string | null => {
    const cached = fileHashes.get(relPath)
    if (cached !== undefined) return cached
    const file = pkg.files.find((entry) => entry.path === relPath)
    if (!file) return null
    const digest = sha256Hex(file.data)
    fileHashes.set(relPath, digest)
    return digest
  }

  const servers: Record<string, string> = {}
  for (const srv of pkg.servers) {
    const payload =
      srv.type === 'stdio'
        ? {
            type: srv.type,
            command: srv.command,
            bundled: srv.bundled,
            bundledHash: srv.bundled ? hashFile(srv.command) : null,
            args: srv.args,
            argFiles: serverReferencedPaths(srv)
              .map((relPath) => [relPath, hashFile(relPath)] as const)
              .filter(([, digest]) => digest !== null),
            env: [...srv.env].sort(([a], [b]) => a.localeCompare(b)),
            cwd: srv.cwd,
          }
        : {
            type: srv.type,
            url: srv.url,
            headers: [...srv.headers].sort(([a], [b]) =>
              a.toLowerCase().localeCompare(b.toLowerCase()),
            ),
          }
    servers[srv.name] = sha256Hex(stableJson(payload))
  }

  const nativeJsonFiles = ['native.json', 'sh.kettu/native.json']
    .map((relPath) => [relPath, hashFile(relPath)] as const)
    .filter(([, digest]) => digest !== null)
  const nativeBinaries = pkg.files
    .filter((entry) => isNativeBinaryPackagePath(entry.path))
    .map((entry) => [entry.path, hashFile(entry.path)] as const)
    .sort(([a], [b]) => a.localeCompare(b))
  const manifestNative = pkg.manifest.kettu?.native ?? null
  const hasNative = pkg.contents.native === true || nativeBinaries.length > 0
  const native = hasNative
    ? sha256Hex(
        stableJson({
          manifestNative,
          nativeJsonFiles,
          nativeBinaries,
        }),
      )
    : null

  return { servers, native }
}

export interface AddedAccess {
  script: boolean
  permissions: string[]
  servers: PluginHeldServer[]
  native: boolean
  nativeDigest?: string
}

/** What a newer version asks for or changes in privileged capabilities compared to the installed one. */
export function addedAccess(
  before: Pick<PluginContents, 'script' | 'permissions'> &
    Partial<Pick<PluginContents, 'servers' | 'native'>>,
  after: Pick<PluginContents, 'script' | 'permissions'> &
    Partial<Pick<PluginContents, 'servers' | 'native'>>,
  digests?: {
    before?: PluginAccessDigests | null
    after?: PluginAccessDigests | null
  },
): AddedAccess {
  const beforeServers = new Map((before.servers ?? []).map((srv) => [srv.name, srv]))
  const beforeServerDigests = digests?.before?.servers
  const afterServerDigests = digests?.after?.servers
  const servers: PluginHeldServer[] = []
  for (const srv of after.servers ?? []) {
    const prev = beforeServers.get(srv.name)
    const afterDigest = afterServerDigests?.[srv.name]
    const beforeDigest = beforeServerDigests?.[srv.name]
    if (!prev) {
      servers.push({
        name: srv.name,
        type: srv.type,
        runs: srv.runs,
        change: 'added',
        ...(afterDigest ? { digest: afterDigest } : {}),
      })
      continue
    }
    const changed =
      prev.type !== srv.type ||
      prev.runs !== srv.runs ||
      (afterDigest !== undefined && beforeDigest !== afterDigest)
    if (changed) {
      servers.push({
        name: srv.name,
        type: srv.type,
        runs: srv.runs,
        change: 'changed',
        ...(afterDigest ? { digest: afterDigest } : {}),
      })
    }
  }

  const afterNativeDigest = digests?.after?.native ?? undefined
  const beforeNativeDigest = digests?.before?.native ?? undefined
  const beforeHasNative = before.native === true || beforeNativeDigest !== undefined
  const afterHasNative = after.native === true || afterNativeDigest !== undefined
  const native =
    afterHasNative &&
    (!beforeHasNative ||
      (afterNativeDigest !== undefined && beforeNativeDigest !== afterNativeDigest))

  return {
    script: before.script === null && after.script !== null,
    permissions: after.permissions.filter((item) => !before.permissions.includes(item)),
    servers,
    native,
    ...(native && afterNativeDigest ? { nativeDigest: afterNativeDigest } : {}),
  }
}

function sourceKey(source: PluginSource, platform: Platform): string {
  if (source.kind === 'local') {
    const resolved = (platform === 'win32' ? path.win32 : path.posix).resolve(source.path)
    return `local:${pathKey(resolved, platform)}`
  }
  if (source.kind === 'kettu') return `kettu:${source.id}`
  const github = githubSource(source.url)
  return github
    ? `github:${github.owner}/${github.repo}/${github.path}`.toLowerCase()
    : `github:${source.url}`
}

export function pluginId(
  source: PluginSource,
  platform: Platform = process.platform as Platform,
): string {
  return `p${createHash('sha256').update(sourceKey(source, platform)).digest('hex').slice(0, 12)}`
}

export class PluginsService {
  private data: PluginsFile | null = null
  private loading: Promise<PluginsFile> | null = null
  private readonly plans = new Map<string, Plan>()
  /** Changes run one at a time. */
  private queue: Promise<unknown> = Promise.resolve()
  private timers: ReturnType<typeof setTimeout>[] = []
  private pendingRemovalTimer: ReturnType<typeof setTimeout> | null = null
  private pendingRemovalAttempts = 0
  private stopped = false
  /** Uninstalled plugins Undo can still bring back, with their items as they were. */
  private readonly trash = new Map<
    string,
    {
      record: PluginRecord
      skills: Map<string, MarketSkill>
      servers: Map<string, MarketServer>
      timer: ReturnType<typeof setTimeout> | null
    }
  >()
  private readonly now: () => number
  private readonly platform: Platform
  private readonly recalls: RecallHold

  constructor(private readonly deps: PluginsDeps) {
    this.now = deps.now ?? Date.now
    this.platform = deps.platform ?? (process.platform as Platform)
    this.recalls = new RecallHold(deps.recalls ?? null, {
      files: (record) => readPackageFolder(this.packageDir(record)),
      turnOff: (record) => {
        record.enabled = false
        this.touch(record)
        this.deps.workflows.changed()
        this.save()
      },
      turnOffItems: (record) => this.switchItems(record, false),
      turnOn: (record) => this.setEnabledLocked(record, true),
      log: deps.log,
    })
  }

  /** Where every plugin's folder lives. */
  get root(): string {
    return path.join(this.deps.userDataPath, 'marketplace', 'kettu-plugins')
  }

  /** A plugin's own folder: its packages, and what it keeps, which go when it does. */
  folderOf(id: string): string {
    return path.join(this.root, id)
  }

  /** The folder a record's package is in. */
  private packageDir(record: Pick<PluginRecord, 'id' | 'dir'>): string {
    return path.join(this.folderOf(record.id), record.dir)
  }

  /** The folder of an installed plugin's package; null for one that is not installed. */
  packageDirOf(pluginId: string): string | null {
    const record = this.data?.plugins[pluginId]
    return record ? this.packageDir(record) : null
  }

  /** A plugin's own folder for what its servers write, which updates keep. */
  private dataDir(id: string): string {
    return path.join(this.folderOf(id), 'data')
  }

  /** Checks for updates a minute after the host starts, then every six hours. */
  start(): void {
    this.stopped = false
    const check = (): void => {
      void this.cleanupPendingRemovals()
      void this.checkUpdates().catch((error: unknown) => {
        this.deps.log('warn', `Could not check the plugins for updates: ${logText(error)}`)
      })
    }
    const first = setTimeout(check, FIRST_CHECK_MS)
    const every = setInterval(check, UPDATE_CHECK_MS)
    first.unref()
    every.unref()
    this.timers = [first, every]
    void this.cleanupPendingRemovals()
  }

  stop(): void {
    this.stopped = true
    for (const timer of this.timers) clearTimeout(timer)
    this.timers = []
    if (this.pendingRemovalTimer) {
      clearTimeout(this.pendingRemovalTimer)
      this.pendingRemovalTimer = null
    }
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }

  async list(): Promise<InstalledKettuPlugin[]> {
    const file = await this.load()
    return Object.values(file.plugins)
      .sort((a, b) => a.contents.title.localeCompare(b.contents.title))
      .map((record) => this.installed(record))
  }

  /** One installed plugin as `list` shows it. */
  async view(id: string): Promise<InstalledKettuPlugin> {
    return this.installed(await this.record(id))
  }

  /** A plugin's title for the thread's lines; null when it is not installed. */
  titleOf(id: string): string | null {
    return this.data?.plugins[id]?.contents.title ?? null
  }

  /** Display metadata for an installed, enabled plugin; null when missing or disabled. */
  infoOf(id: string, locale = 'en'): { name: string; title: string; icon: string | null } | null {
    const record = this.data?.plugins[id]
    if (!record || !record.enabled) return null
    return {
      name: record.contents.name,
      title: pluginText(record.contents.titles, record.contents.title, locale),
      icon: record.contents.icon,
    }
  }

  /** Whether a plugin is installed and on; its workflows cannot start a task while it is off. */
  on(id: string): boolean {
    return this.data?.plugins[id]?.enabled === true
  }

  /** The views of a plugin that is on and has a script; none otherwise. */
  views(id: string): PluginViewDecl[] {
    const record = this.data?.plugins[id]
    return record?.enabled && record.contents.script ? [...record.contents.views] : []
  }

  /** The Search actions of a plugin that is on and has a script; none otherwise. */
  actions(id: string): PluginActionDecl[] {
    const record = this.data?.plugins[id]
    return record?.enabled && record.contents.script ? [...(record.contents.actions ?? [])] : []
  }

  /** The slot entries of a plugin that is on and has a script; none otherwise. */
  slots(id: string): PluginSlotDecl[] {
    const record = this.data?.plugins[id]
    return record?.enabled && record.contents.script ? [...(record.contents.slots ?? [])] : []
  }

  /**
   * What the plugins that are on and have a script declare for the composer's `@` menu, for links
   * in replies and as tools, in the order the plugins were installed. A plugin that declares none
   * of them is left out.
   */
  refSources(): PluginRefSource[] {
    const toolsOf = (record: PluginRecord): string[] =>
      record.contents.permissions.includes('tools')
        ? record.contents.tools.map((tool) => pluginToolName(record.contents.name, tool.name))
        : []
    return Object.values(this.data?.plugins ?? {})
      .filter(
        (record) =>
          record.enabled &&
          record.contents.script !== null &&
          (record.contents.mentions.length > 0 ||
            record.contents.links.length > 0 ||
            toolsOf(record).length > 0),
      )
      .sort((a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id))
      .map((record) => ({
        pluginId: record.id,
        name: record.contents.name,
        title: record.contents.title,
        icon: record.contents.icon,
        mentions: record.contents.mentions,
        links: record.contents.links,
        tools: toolsOf(record),
        revision: `${record.dir}:${record.updatedAt}`,
      }))
  }

  /**
   * The scripts of the plugins that are on, each with its file on the host and the permissions
   * of the version in place. An update that waits for the user is not in place, so a script
   * never has what only that update asks for. A script is woken by the events its manifest
   * names, by the views and actions it declares, and by nothing else.
   */
  scripts(): InstalledScript[] {
    return Object.values(this.data?.plugins ?? {}).flatMap((record) =>
      record.enabled && record.contents.script
        ? [
            {
              id: record.id,
              scriptPath: path.join(
                this.packageDir(record),
                ...record.contents.script.entry.split('/'),
              ),
              activation: [
                ...record.contents.events,
                ...record.contents.views.map((view) => viewTrigger(view.id)),
                ...record.contents.mentions.map((source) => mentionTrigger(source.id)),
                ...record.contents.links.map((link) => linkTrigger(link.id)),
                ...(record.contents.permissions.includes('tools')
                  ? record.contents.tools.map((tool) => toolTrigger(tool.name))
                  : []),
                ...(record.contents.actions ?? []).map((action) => actionTrigger(action.id)),
                ...(record.contents.slots ?? []).map((entry) => slotTrigger(entry.id)),
                ...(record.contents.channels ?? []).map((channel) => channelTrigger(channel.id)),
                ...(record.contents.permissions.includes('bots.bridge')
                  ? (record.contents.botChannels ?? []).map((channel) =>
                      botChannelTrigger(channel.id),
                    )
                  : []),
                ...(record.contents.syncBackend
                  ? [syncBackendTrigger(record.contents.syncBackend.id)]
                  : []),
                ...(record.contents.memoryBackend
                  ? [memoryBackendTrigger(record.contents.memoryBackend.id)]
                  : []),
                ...(record.contents.quotaSource
                  ? [quotaSourceTrigger(record.contents.quotaSource.id)]
                  : []),
                ...(record.contents.permissions.includes('remote.stream')
                  ? [PLUGIN_REMOTE_MESSAGE_EVENT]
                  : []),
              ],
              // Track only the installed package copy so setting changes deliver
              // `settings.changed` without unloading and restarting a running script.
              revision: `${record.dir}:${record.contents.script.entry}`,
              permissions: [...record.contents.permissions],
            },
          ]
        : [],
    )
  }

  /**
   * The tools of the plugins that are on, a plugin's that has a script and the `tools` permission
   * of the version in place, in the order the plugins were installed.
   */
  tools(): InstalledTool[] {
    return Object.values(this.data?.plugins ?? {})
      .filter(
        (record) =>
          record.enabled &&
          record.contents.script !== null &&
          record.contents.permissions.includes('tools'),
      )
      .sort((a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id))
      .flatMap((record) =>
        record.contents.tools.map((tool) => ({
          ...tool,
          pluginId: record.id,
          pluginName: record.contents.name,
          plugin: record.contents.title,
          agents: record.toolAgents === 'all' ? 'all' : [...record.toolAgents],
        })),
      )
  }

  /** Picks the agents the plugin's tools go to, in place of what it had. */
  setToolAgents(id: string, agents: 'all' | readonly AgentId[]): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      const next = agents === 'all' ? 'all' : [...new Set(agents)]
      if (JSON.stringify(next) !== JSON.stringify(record.toolAgents)) {
        record.toolAgents = next
        this.save()
      }
      return this.installed(record)
    })
  }

  /**
   * The line a plugin's script sets about itself, or null to clear it; Kettu's own judgment of the
   * plugin's state never reads it. Throws for a text that is not one line of plain text.
   */
  setStatus(id: string, value: unknown): void {
    const status = pluginStatusText(value)
    const record = this.data?.plugins[id]
    if (!record) throw new Error('The plugin is not installed')
    if (record.status === status) return
    record.status = status
    this.save()
  }

  /** All bidirectional Bot channels declared by enabled plugins with the `bots.bridge` permission. */
  botChannels(): InstalledBotChannel[] {
    return Object.values(this.data?.plugins ?? {})
      .filter(
        (record) =>
          record.enabled &&
          record.contents.script !== null &&
          record.contents.permissions.includes('bots.bridge') &&
          (record.contents.botChannels?.length ?? 0) > 0,
      )
      .sort((a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id))
      .flatMap((record) => {
        const secrets = new Set(this.deps.secretsSet?.(record.id) ?? [])
        const missingRequiredSettings = record.contents.settings
          .filter((setting) => {
            if (!setting.required) return false
            if (setting.type === 'secret') return !secrets.has(setting.key)
            if (setting.type !== 'string' && setting.type !== 'url') return false
            const value = effectiveSetting(setting, record.values[setting.key])
            return typeof value !== 'string' || value.trim() === ''
          })
          .map((setting) => setting.key)
        return (record.contents.botChannels ?? []).map((channel) => ({
          channelKey: botChannelKey(record.id, channel.id),
          pluginId: record.id,
          pluginName: record.contents.name,
          pluginTitle: record.contents.title,
          pluginIcon: record.contents.icon,
          channel,
          permissions: [...record.contents.permissions],
          missingRequiredSettings,
        }))
      })
  }

  /** 列出所有已启用且带脚本的插件声明的 E2EE 云同步存储后端摘要（按安装顺序稳定排序）。 */
  syncBackends(locale: string): PluginSyncBackendInfo[] {
    return Object.values(this.data?.plugins ?? {})
      .filter(
        (record) =>
          record.enabled &&
          record.contents.script !== null &&
          record.contents.syncBackend !== null &&
          record.contents.syncBackend !== undefined,
      )
      .sort((a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id))
      .map((record) => {
        const decl = record.contents.syncBackend!
        const name = pluginText(decl.title, record.contents.title, locale)
        const description = decl.description ? pluginText(decl.description, '', locale).trim() : ''
        return {
          id: pluginSyncBackendId(record.id, decl.id),
          pluginId: record.id,
          backendId: decl.id,
          name,
          ...(description ? { description } : {}),
        }
      })
  }

  /** 返回指定已启用插件声明的云同步存储后端；未安装、未启用、无脚本或未声明时返回 null。 */
  syncBackendOf(id: string): PluginSyncBackendDecl | null {
    const record = this.data?.plugins[id]
    if (!record?.enabled || !record.contents.script) return null
    return record.contents.syncBackend ?? null
  }

  /** Evaluates the live readiness state of an installed memory backend plugin. */
  private memoryBackendState(record: PluginRecord): PluginMemoryBackendState {
    if (!record.enabled) return 'disabled'
    if ((this.deps.scriptState?.(record.id) ?? 'idle') === 'disabled') return 'error'
    const secrets = new Set(this.deps.secretsSet?.(record.id) ?? [])
    const missingRequired = record.contents.settings.some((setting) => {
      if (!setting.required) return false
      if (setting.type === 'secret') return !secrets.has(setting.key)
      if (setting.type !== 'string' && setting.type !== 'url') return false
      const value = effectiveSetting(setting, record.values[setting.key])
      return typeof value !== 'string' || value.trim() === ''
    })
    return missingRequired ? 'needs_setup' : 'ready'
  }

  /** Lists all installed script plugins declaring `memoryBackend` with live health state (ordered stably). */
  memoryBackends(locale: string): PluginMemoryBackendInfo[] {
    return Object.values(this.data?.plugins ?? {})
      .filter(
        (record) =>
          record.contents.script !== null &&
          record.contents.memoryBackend !== null &&
          record.contents.memoryBackend !== undefined,
      )
      .sort((a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id))
      .map((record) => {
        const decl = record.contents.memoryBackend!
        const name = pluginText(decl.title, record.contents.title, locale)
        const description = decl.description ? pluginText(decl.description, '', locale).trim() : ''
        return {
          id: pluginMemoryBackendId(record.id, decl.id),
          pluginId: record.id,
          backendId: decl.id,
          name,
          ...(description ? { description } : {}),
          layers: [...decl.layers],
          capabilities: { ...decl.capabilities },
          state: this.memoryBackendState(record),
          statusText: record.status,
        }
      })
  }

  /** Returns the declared memory backend and live readiness state for an installed plugin; null if absent. */
  memoryBackendOf(id: string): InstalledMemoryBackend | null {
    const record = this.data?.plugins[id]
    if (!record?.contents.script || !record.contents.memoryBackend) return null
    return {
      pluginId: record.id,
      decl: record.contents.memoryBackend,
      state: this.memoryBackendState(record),
      statusText: record.status,
    }
  }

  /** Lists all installed script plugins declaring `quotaSource` with live readiness state. */
  quotaSources(locale: string): InstalledQuotaSource[] {
    return Object.values(this.data?.plugins ?? {})
      .filter(
        (record) =>
          record.contents.script !== null &&
          record.contents.quotaSource !== null &&
          record.contents.quotaSource !== undefined,
      )
      .sort((a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id))
      .map((record) => {
        const decl = record.contents.quotaSource!
        const title = pluginText(decl.title, record.contents.title, locale)
        const desc = decl.description ? pluginText(decl.description, '', locale).trim() : ''
        const state: ExternalQuotaSourceState = this.memoryBackendState(record)
        return {
          pluginId: record.id,
          decl,
          title,
          description: desc || null,
          state,
          minRefreshSeconds: decl.minRefreshSeconds ?? EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds,
        }
      })
  }

  /** Returns the declared quota source and live readiness state for an installed plugin; null if absent. */
  quotaSourceOf(id: string, locale = 'en'): InstalledQuotaSource | null {
    const record = this.data?.plugins[id]
    if (!record?.contents.script || !record.contents.quotaSource) return null
    const decl = record.contents.quotaSource
    const title = pluginText(decl.title, record.contents.title, locale)
    const desc = decl.description ? pluginText(decl.description, '', locale).trim() : ''
    const state: ExternalQuotaSourceState = this.memoryBackendState(record)
    return {
      pluginId: record.id,
      decl,
      title,
      description: desc || null,
      state,
      minRefreshSeconds: decl.minRefreshSeconds ?? EXTERNAL_QUOTA_LIMITS.defaultRefreshSeconds,
    }
  }

  /**
   * 导出所有已启用且带脚本的插件权限映射与展示标题，供主进程同步至 `remote-host`
   * 执行 `PluginStreamBus` 鉴权与活跃隧道展示。
   */
  pluginPermissionSnapshot(): {
    permissions: Record<string, string[]>
    titles: Record<string, string>
  } {
    const permissions: Record<string, string[]> = {}
    const titles: Record<string, string> = {}
    for (const record of Object.values(this.data?.plugins ?? {})) {
      if (!record.enabled || !record.contents.script) continue
      permissions[record.id] = [...record.contents.permissions]
      titles[record.id] = record.contents.title
    }
    return { permissions, titles }
  }

  /** Granted permissions of the installed version of a plugin; empty when missing or off. */
  permissionsOf(pluginId: string): readonly string[] {
    const record = this.data?.plugins[pluginId]
    return record?.enabled ? record.contents.permissions : []
  }

  /** Normalized origins (`http(s)://host[:port]`) explicitly saved in `url` settings of a plugin. */
  customOrigins(pluginId: string): string[] {
    const record = this.data?.plugins[pluginId]
    if (!record) return []
    const origins: string[] = []
    for (const setting of record.contents.settings) {
      if (setting.type !== 'url') continue
      // Only explicitly user-saved values authorize custom origins; never trust manifest defaults.
      const value = record.values[setting.key]
      if (typeof value !== 'string' || !value.trim()) continue
      const origin = customUrlOrigin(value)
      if (origin && !origins.includes(origin)) origins.push(origin)
    }
    return origins
  }

  /**
   * The channels of the plugins that are on and have a script, each with the kinds the user sends
   * to it. A channel with none is left out, since no notice is told to it.
   */
  channelRoutes(): ChannelRoute[] {
    return Object.values(this.data?.plugins ?? {}).flatMap((record) =>
      record.enabled && record.contents.script
        ? (record.contents.channels ?? []).flatMap((channel) => {
            const kinds = record.channelKinds[channel.id] ?? []
            return kinds.length === 0
              ? []
              : [
                  {
                    pluginId: record.id,
                    channel: channel.id,
                    kinds,
                    permissions: record.contents.permissions,
                  },
                ]
          })
        : [],
    )
  }

  /** Picks which kinds of notice go to one of the plugin's channels; none turns it off. */
  setChannelKinds(
    id: string,
    channel: string,
    kinds: readonly PluginNoticeKind[],
  ): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      if (!(record.contents.channels ?? []).some((item) => item.id === channel)) {
        throw new HostError('invalid_params', t('plugins.noChannel', { channel }))
      }
      const picked = [...new Set(kinds)]
      const before = record.channelKinds[channel] ?? []
      if (picked.length !== before.length || picked.some((kind) => !before.includes(kind))) {
        if (picked.length === 0) delete record.channelKinds[channel]
        else record.channelKinds[channel] = picked
        this.save()
      }
      return this.installed(record)
    })
  }

  /** What a setting of the plugin holds now, for its script; a secret is kept elsewhere. */
  settingValue(id: string, key: string): PluginSettingValue {
    const record = this.data?.plugins[id]
    const setting = record?.contents.settings.find((item) => item.key === key)
    if (!record || !setting || setting.type === 'secret') {
      throw new Error(`The plugin declares no setting "${key.slice(0, 100)}" besides its secrets`)
    }
    return effectiveSetting(setting, record.values[key])!
  }

  /** What a plugin keeps in its settings record, declared now or not, its secrets aside. */
  storedValues(id: string): Readonly<Record<string, unknown>> {
    return this.data?.plugins[id]?.values ?? {}
  }

  /** Whether the plugin declares a secret under this key. */
  declaresSecret(id: string, key: string): boolean {
    return (
      this.data?.plugins[id]?.contents.settings.some(
        (item) => item.key === key && item.type === 'secret',
      ) ?? false
    )
  }

  /** Sets a setting that is not a secret, to a value its declaration takes. */
  setSetting(id: string, key: string, value: unknown): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      const setting = record.contents.settings.find((item) => item.key === key)
      if (!setting) throw new HostError('invalid_params', t('plugins.noSetting', { key }))
      const checked = checkSetting(setting, value)
      if ('error' in checked) throw new HostError('invalid_params', checked.error)
      const needsExplicitUrlSave =
        setting.type === 'url' && record.values[key] === undefined && checked.value !== ''
      if (needsExplicitUrlSave || effectiveSetting(setting, record.values[key]) !== checked.value) {
        record.values[key] = checked.value
        this.touch(record)
        await this.deps.settingChanged?.(id, key)
        this.save()
      }
      return this.installed(record)
    })
  }

  /** Records that a plugin's secret changed so views and link cards refresh. */
  secretChanged(id: string): Promise<InstalledKettuPlugin | null> {
    return this.queued(async () => {
      const record = (await this.load()).plugins[id]
      if (!record) return null
      this.touch(record)
      this.save()
      return this.installed(record)
    })
  }

  /**
   * The commands, roles, themes or templates of the plugins that are on, each with its file on
   * the host. Their own features read and use them.
   */
  async resources(kind: 'commands' | 'roles' | 'themes' | 'templates'): Promise<PluginResource[]> {
    const file = await this.load()
    return Object.values(file.plugins)
      .filter((record) => record.enabled)
      .flatMap((record) =>
        record.contents[kind].map((item) => ({
          ...item,
          pluginId: record.id,
          pluginName: record.contents.name,
          plugin: record.contents.title,
          file: path.join(this.packageDir(record), ...item.path.split('/')),
        })),
      )
  }

  /**
   * Reads a source's package and says what it holds and would run. Fetching it is all that
   * happens: nothing is written into the host's data and nothing of it runs.
   */
  async inspect(source: PluginSource): Promise<PluginPlan> {
    const [fetched] = await Promise.all([this.fetch(source), this.deps.recalls?.fresh()])
    const file = await this.load()
    const id = pluginId(source, this.platform)
    const token = randomUUID()
    for (const [key, plan] of this.plans) {
      if (this.now() - plan.at >= PLAN_MS) this.plans.delete(key)
    }
    while (this.plans.size >= MAX_PLANS) this.plans.delete(this.plans.keys().next().value!)
    this.plans.set(token, { ...fetched, source, at: this.now() })
    const { skills } = await this.deps.settings()
    return {
      token,
      source,
      contents: fetched.pkg.contents,
      replaces: file.plugins[id] ? id : null,
      // Older clients keep Install off for any reason given here.
      blocked: null,
      skipped: taken(id, fetched.pkg.contents.skills, skills),
      recall: this.recalls.named({ ...fetched, source }, file.plugins[id]?.recallsAccepted),
    }
  }

  /** Forgets an inspected package the user did not install. */
  discard(token: string): void {
    this.plans.delete(token)
  }

  /**
   * Installs the package an inspection showed, in place of the plugin from the same source. One a
   * recall names is refused unless the user said yes to that recall, which `acceptRecall` names.
   */
  install(token: string, acceptRecall?: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const plan = this.plans.get(token)
      if (!plan || this.now() - plan.at >= PLAN_MS) {
        this.plans.delete(token)
        throw notFound(t('plugins.noPlan'))
      }
      const id = pluginId(plan.source, this.platform)
      const file = await this.load()
      // Installed again while its Undo waits: the kept folder is its folder again.
      if (this.trash.has(id)) {
        this.dropTrash(id)
        if (file.pendingRemovals?.includes(id)) {
          this.setPendingRemovals(
            file,
            file.pendingRemovals.filter((item) => item !== id),
          )
        }
      }
      const before = file.plugins[id]
      const record = await this.put(id, plan.source, plan, before, false, false, acceptRecall)
      this.plans.delete(token)
      if (plan.source.kind === 'kettu' && record.revision) {
        this.deps.count?.(plan.source.id, record.revision, before ? 'update' : 'install')
      }
      return this.installed(record)
    })
  }

  /**
   * Uninstalls a plugin with every item it brought and its own folder. An undoable uninstall keeps its folder, data and secrets for
   * `UNINSTALL_UNDO_MS`, so `restore` brings it back as it was; the folder is listed for removal,
   * so a host that stops meanwhile removes it when it starts again.
   */
  uninstall(id: string, options?: { undoable?: boolean }): Promise<void> {
    return this.queued(() => this.uninstallLocked(id, options?.undoable === true))
  }

  /** Runs uninstall under the serial queue lock for both direct uninstall and sync removal. */
  private async uninstallLocked(id: string, undoable = false): Promise<void> {
    const record = await this.record(id)
    const file = await this.load()
    const settings = undoable ? await this.deps.settings() : null
    await this.deps.editSettings({
      skills: { remove: record.kept.skills },
      servers: { remove: record.kept.servers },
    })
    await this.deps.workflows.remove(id)
    // Remove the persisted record and stop/clean up the runtime before touching the folder on
    // disk so a file lock (such as EBUSY/EPERM on Windows) never leaves the plugin half-uninstalled.
    delete file.plugins[id]
    if (settings) {
      this.dropTrash(id)
      const timer = setTimeout(() => void this.purge(id), UNINSTALL_UNDO_MS)
      timer.unref?.()
      this.trash.set(id, {
        record,
        skills: new Map(
          settings.skills
            .filter((item) => record.kept.skills.includes(item.id))
            .map((item) => [item.id, item]),
        ),
        servers: new Map(
          settings.servers
            .filter((item) => record.kept.servers.includes(item.id))
            .map((item) => [item.id, item]),
        ),
        timer,
      })
      if (!file.pendingRemovals?.includes(id)) {
        this.setPendingRemovals(file, [...(file.pendingRemovals ?? []), id])
      }
    }
    this.save()
    await this.deps.removed?.(id, { keepSecrets: settings !== null })
    if (!settings) await this.removePluginFolderLocked(id, file)
  }

  /** Whether an uninstalled plugin can still be brought back. */
  restorable(id: string): boolean {
    return this.trash.has(id)
  }

  /** Brings back a plugin uninstalled within `UNINSTALL_UNDO_MS`, its items as they were. */
  restore(id: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const entry = this.trash.get(id)
      if (!entry) throw new HostError('conflict', t('plugins.noRestore'))
      const file = await this.load()
      if (file.plugins[id]) throw new HostError('conflict', t('plugins.noRestore'))
      const { record } = entry
      const files = await readPackageFolder(this.packageDir(record))
      const pkg = readPackage(files, this.deps.appVersion)
      this.dropTrash(id)
      file.plugins[id] = record
      if (file.pendingRemovals?.includes(id)) {
        this.setPendingRemovals(
          file,
          file.pendingRemovals.filter((item) => item !== id),
        )
      }
      await this.apply(record, pkg, record.dir, {
        skills: entry.skills,
        servers: entry.servers,
        wasOn: [...record.wasOn],
        channelKinds: record.channelKinds,
      })
      await this.recalls.settle(record)
      this.save()
      return this.installed(record)
    })
  }

  private dropTrash(id: string): void {
    const entry = this.trash.get(id)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.trash.delete(id)
  }

  /** Undo ran out: the folder and the secrets kept for it go. */
  private purge(id: string): Promise<void> {
    return this.queued(async () => {
      if (!this.trash.has(id)) return
      this.dropTrash(id)
      const file = await this.load()
      if (file.plugins[id]) return
      await this.removePluginFolderLocked(id, file)
      await this.deps.purged?.(id)
    })
  }

  /** Retries removing plugin or stale version folders whose deletion failed earlier. */
  cleanupPendingRemovals(): Promise<void> {
    return this.queued(async () => {
      const file = await this.load()
      const pending = file.pendingRemovals
      if (!pending || pending.length === 0) {
        this.pendingRemovalAttempts = 0
        return
      }
      const remaining: string[] = []
      for (const entry of pending) {
        const target = parsePendingRemoval(entry)
        if (!target) continue
        if (target.kind === 'plugin') {
          if (file.plugins[target.id]) continue
          // Kept for Undo: its own timer removes it.
          if (this.trash.has(target.id)) {
            remaining.push(entry)
            continue
          }
          try {
            await this.removeDir(this.folderOf(target.id))
            await this.deps.purged?.(target.id)
          } catch (error) {
            this.deps.log(
              'warn',
              `Retry removing folder for uninstalled plugin ${target.id} failed: ${logText(error)}`,
            )
            remaining.push(entry)
          }
          continue
        }
        const record = file.plugins[target.id]
        if (record && (record.dir === target.dir || record.previous?.dir === target.dir)) {
          continue
        }
        try {
          await this.removeDir(this.packageDir({ id: target.id, dir: target.dir }))
        } catch (error) {
          this.deps.log(
            'warn',
            `Retry removing old version folder ${target.dir} for plugin ${target.id} failed: ${logText(error)}`,
          )
          remaining.push(entry)
        }
      }
      this.setPendingRemovals(file, remaining)
      if (remaining.length === 0) {
        this.clearPendingRemovalTimer()
      } else {
        this.schedulePendingRemovalRetry()
      }
    })
  }

  private removeDir(dir: string): Promise<void> {
    return this.deps.removeDir ? this.deps.removeDir(dir) : rm(dir, RM_DIR)
  }

  private clearPendingRemovalTimer(): void {
    this.pendingRemovalAttempts = 0
    if (this.pendingRemovalTimer) {
      clearTimeout(this.pendingRemovalTimer)
      this.pendingRemovalTimer = null
    }
  }

  private setPendingRemovals(file: PluginsFile, entries: readonly string[]): boolean {
    const next = sanitizePendingRemovals(entries, file.plugins)
    const prev = file.pendingRemovals ?? []
    if (next.length === prev.length && next.every((item, index) => item === prev[index])) {
      return false
    }
    if (next.length === 0) {
      delete file.pendingRemovals
      this.clearPendingRemovalTimer()
    } else {
      file.pendingRemovals = next
    }
    this.deps.file.save(file)
    return true
  }

  private async removePluginFolderLocked(id: string, file: PluginsFile): Promise<void> {
    try {
      await this.removeDir(this.folderOf(id))
      const matchesPlugin = (item: string): boolean => item === id || item.startsWith(`${id}/`)
      if (file.pendingRemovals?.some(matchesPlugin)) {
        this.setPendingRemovals(
          file,
          file.pendingRemovals.filter((item) => !matchesPlugin(item)),
        )
      }
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not remove folder for uninstalled plugin ${id}; will retry later: ${logText(error)}`,
      )
      this.setPendingRemovals(file, [...(file.pendingRemovals ?? []), id])
      this.pendingRemovalAttempts = 0
      this.schedulePendingRemovalRetry()
    }
  }

  private async removePackageDirLocked(id: string, dir: string, file: PluginsFile): Promise<void> {
    const entry = `${id}/${dir}`
    try {
      await this.removeDir(this.packageDir({ id, dir }))
      if (file.pendingRemovals?.includes(entry)) {
        this.setPendingRemovals(
          file,
          file.pendingRemovals.filter((item) => item !== entry),
        )
      }
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not remove old version folder ${dir} for plugin ${id}; will retry later: ${logText(error)}`,
      )
      this.setPendingRemovals(file, [...(file.pendingRemovals ?? []), entry])
      this.pendingRemovalAttempts = 0
      this.schedulePendingRemovalRetry()
    }
  }

  private schedulePendingRemovalRetry(): void {
    if (this.stopped || this.pendingRemovalTimer) return
    if (this.pendingRemovalAttempts >= PENDING_REMOVAL_MAX_ATTEMPTS) return
    const delay = Math.min(PENDING_REMOVAL_RETRY_MS * 2 ** this.pendingRemovalAttempts, 60_000)
    this.pendingRemovalAttempts++
    this.pendingRemovalTimer = setTimeout(() => {
      this.pendingRemovalTimer = null
      if (this.stopped) return
      void this.cleanupPendingRemovals()
    }, delay)
    this.pendingRemovalTimer.unref?.()
  }

  /**
   * Turns a plugin off or on. Off turns off the skills and servers of it that were on, which on
   * turns on again; its workflows, commands, roles, themes and templates follow the plugin. One a
   * recall names is turned on only when `acceptRecall` is that recall's id: the user read why it
   * was stopped, and this host does not stop it for that again.
   */
  setEnabled(id: string, enabled: boolean, acceptRecall?: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      if (enabled) await this.recalls.agree(record, acceptRecall)
      const changed = await this.setEnabledLocked(record, enabled)
      if (changed) this.save()
      return this.installed(record)
    })
  }

  /** 在串行队列锁内切换插件启停态，返回是否发生实际变更。 */
  private async setEnabledLocked(record: PluginRecord, enabled: boolean): Promise<boolean> {
    if (record.recall) {
      // Off until the recall is withdrawn or the user says yes to it; then it goes back to this.
      if (record.recall.wasEnabled === enabled) return false
      record.recall.wasEnabled = enabled
      return true
    }
    if (record.enabled === enabled) return false
    await this.switchItems(record, enabled)
    record.enabled = enabled
    this.touch(record)
    this.deps.workflows.changed()
    return true
  }

  /** Turns the plugin's skills and servers off, or the ones that were on on again. */
  private async switchItems(record: PluginRecord, enabled: boolean): Promise<boolean> {
    const settings = await this.deps.settings()
    const own = new Set([...record.kept.skills, ...record.kept.servers])
    const switched = <T extends { id: string; on: boolean }>(list: readonly T[]): T[] =>
      list
        .filter((item) => own.has(item.id) && (enabled ? record.wasOn.includes(item.id) : item.on))
        .map((item) => ({ ...item, on: enabled }))
    const skills = switched(settings.skills)
    const servers = switched(settings.servers)
    const items = [...skills, ...servers].map((item) => item.id)
    if (items.length > 0) {
      await this.deps.editSettings({ skills: { put: skills }, servers: { put: servers } })
    }
    record.wasOn = enabled ? [] : [...new Set([...record.wasOn, ...items])]
    return items.length > 0
  }

  /**
   * Holds every plugin against the list of recalls: one it names is turned off with all it runs,
   * and one it no longer names goes back to what it was.
   */
  applyRecalls(): Promise<void> {
    return this.queued(async () => {
      const file = await this.load()
      let changed = false
      for (const record of Object.values(file.plugins)) {
        if (await this.recalls.settle(record)) changed = true
      }
      if (changed) this.save()
    })
  }

  /** Whether a recall keeps any plugin off. */
  anyRecalled(): boolean {
    return Object.values(this.data?.plugins ?? {}).some((record) => record.recall !== undefined)
  }

  /** The fingerprint of the package in place, which names a plugin that no listing names. */
  async fingerprint(id: string): Promise<string> {
    return this.recalls.fingerprint(await this.record(id))
  }

  /** 导出供配置 E2EE 云同步使用的已安装插件快照，并附带原生能力/原生二进制/本地命令特征标记。 */
  async listForSync(): Promise<HostSyncInstalledPlugin[]> {
    const file = await this.load()
    const records = Object.values(file.plugins).sort((a, b) =>
      a.contents.title.localeCompare(b.contents.title),
    )
    const out: HostSyncInstalledPlugin[] = []
    for (const record of records) {
      // A recall is this host's own to act on, so what syncs is what the user chose.
      const enabled = record.recall?.wasEnabled ?? record.enabled
      const base = { ...this.installed(record), enabled }
      if (record.development || record.source.kind === 'local') {
        out.push(base)
        continue
      }
      const hasNative = record.contents.native === true
      const hasStdio = record.contents.servers.some((server) => server.type === 'stdio')
      const hasNativeBinary =
        hasNative || hasStdio || (await packageDirHasNativeBinary(this.packageDir(record)))
      out.push(hasNativeBinary ? { ...base, hasNativeBinary: true } : base)
    }
    return out
  }

  /**
   * 应用来自云同步的便携插件条目（已通过主进程 S6 门禁校验）：
   * - 已有非开发插件：仅合并更新非密钥设置、`toolAgents`、`channelKinds` 与启停态，严禁覆盖或清空本机密钥；
   * - 远端新增插件：按 `source` 走既有插件下载与安全校验管线安装，并校验能力未超出已审批范围后恢复非密钥设置；
   * - 任何单插件下载/安装失败均捕获为清晰告警，绝不阻断其余同步项。
   */
  syncUpsert(
    item: HostSyncPluginItem,
  ): Promise<{ status: 'installed' | 'updated' | 'skipped'; warning?: string }> {
    return this.queued(async () => {
      const source = item.source
      if (!source || (source.kind !== 'kettu' && source.kind !== 'github')) {
        return {
          status: 'skipped',
          warning: `Skipped plugin sync item with unsupported source: ${item.id}`,
        }
      }
      const file = await this.load()
      const targetId = pluginId(source, this.platform)
      let record =
        file.plugins[targetId] ??
        Object.values(file.plugins).find(
          (candidate) =>
            !candidate.development &&
            candidate.source.kind !== 'local' &&
            stablePluginSyncId(candidate.source) === item.id,
        )

      if (record) {
        if (record.development || record.source.kind === 'local') {
          return {
            status: 'skipped',
            warning: `Skipped local development plugin during sync: ${record.id}`,
          }
        }
        const merged = this.mergeNonSecretSettingsLocked(record, item)
        const enabledChanged = await this.setEnabledLocked(record, Boolean(item.enabled))
        if (merged.changed || enabledChanged) {
          this.touch(record)
          for (const key of merged.settingKeys) {
            await this.deps.settingChanged?.(record.id, key)
          }
          this.save()
        }
        return { status: 'updated' }
      }

      // 远端新增插件：通过既有下载与包安全检查管线拉取并安装
      let fetched: Fetched
      try {
        fetched = await this.fetch(source)
      } catch (error) {
        const message = `Failed to download synced plugin ${item.id}: ${logText(error)}`
        this.deps.log('warn', message)
        return { status: 'skipped', warning: message }
      }

      // 纵深防线：核对实际下载包的能力未超出 S6 审批清单，防范远端包能力膨胀绕过门禁
      const actualHasScript = fetched.pkg.contents.script !== null
      const actualHasNative =
        fetched.pkg.contents.native === true ||
        fetched.pkg.contents.servers.some((server) => server.type === 'stdio') ||
        fetched.pkg.files.some((entry) => isNativeBinaryPackagePath(entry.path))
      const approvedPerms = new Set(item.permissions ?? [])
      const extraPerms = fetched.pkg.contents.permissions.filter((perm) => !approvedPerms.has(perm))
      if (
        (actualHasScript && !item.hasScript) ||
        (actualHasNative && !item.hasNativeBinary) ||
        extraPerms.length > 0
      ) {
        const message = `Refused to install synced plugin ${item.id}: package capabilities exceed approved manifest`
        this.deps.log('warn', message)
        return { status: 'skipped', warning: message }
      }

      try {
        record = await this.put(targetId, source, fetched, undefined, false)
        if (source.kind === 'kettu' && record.revision) {
          this.deps.count?.(source.id, record.revision, 'install')
        }
      } catch (error) {
        const message = `Failed to install synced plugin ${item.id}: ${logText(error)}`
        this.deps.log('warn', message)
        return { status: 'skipped', warning: message }
      }

      const merged = this.mergeNonSecretSettingsLocked(record, item)
      const enabledChanged = await this.setEnabledLocked(record, Boolean(item.enabled))
      if (merged.changed || enabledChanged) {
        this.touch(record)
        for (const key of merged.settingKeys) {
          await this.deps.settingChanged?.(record.id, key)
        }
        this.save()
      }
      return { status: 'installed' }
    })
  }

  /**
   * 同步卸载远端已删除的非本地开发插件；绝不误删本地开发目录插件。
   */
  syncRemove(stableId: string): Promise<{ removed: boolean; warning?: string }> {
    return this.queued(async () => {
      const file = await this.load()
      const target = Object.values(file.plugins).find(
        (candidate) =>
          !candidate.development &&
          candidate.source.kind !== 'local' &&
          stablePluginSyncId(candidate.source) === stableId,
      )
      if (!target) return { removed: false }
      try {
        await this.uninstallLocked(target.id)
        return { removed: true }
      } catch (error) {
        const message = `Failed to uninstall synced plugin ${stableId}: ${logText(error)}`
        this.deps.log('warn', message)
        return { removed: false, warning: message }
      }
    })
  }

  /**
   * 合并便携插件中的非密钥设置、`toolAgents` 与 `channelKinds`，绝不触碰任何 `secret` 设置或密钥库。
   */
  private mergeNonSecretSettingsLocked(
    record: PluginRecord,
    item: HostSyncPluginItem,
  ): { changed: boolean; settingKeys: string[] } {
    const settingKeys: string[] = []
    let metaChanged = false

    for (const [key, rawValue] of Object.entries(item.values ?? {})) {
      const setting = record.contents.settings.find((decl) => decl.key === key)
      // 严禁写入或清空任何 secret 声明项
      if (!setting || setting.type === 'secret') continue
      const checked = checkSetting(setting, rawValue)
      if ('error' in checked) continue
      const needsExplicitUrlSave =
        setting.type === 'url' && record.values[key] === undefined && checked.value !== ''
      if (needsExplicitUrlSave || effectiveSetting(setting, record.values[key]) !== checked.value) {
        record.values[key] = checked.value
        settingKeys.push(key)
      }
    }

    if (item.toolAgents !== undefined) {
      const nextAgents: 'all' | AgentId[] =
        item.toolAgents === 'all'
          ? 'all'
          : withLocalAgents(
              [...new Set(item.toolAgents.filter((id) => isAgentId(id)))],
              record.toolAgents,
            )
      if (JSON.stringify(nextAgents) !== JSON.stringify(record.toolAgents)) {
        record.toolAgents = nextAgents
        metaChanged = true
      }
    }

    if (item.channelKinds !== undefined) {
      const declaredChannels = new Set((record.contents.channels ?? []).map((ch) => ch.id))
      const nextChannelKinds: Record<string, PluginNoticeKind[]> = {}
      for (const [channelId, rawKinds] of Object.entries(item.channelKinds)) {
        if (!declaredChannels.has(channelId) || !Array.isArray(rawKinds)) continue
        const kinds = [...new Set(rawKinds.filter(isPluginNoticeKind))]
        if (kinds.length > 0) nextChannelKinds[channelId] = kinds
      }
      if (JSON.stringify(nextChannelKinds) !== JSON.stringify(record.channelKinds)) {
        record.channelKinds = nextChannelKinds
        metaChanged = true
      }
    }

    return {
      changed: settingKeys.length > 0 || metaChanged,
      settingKeys,
    }
  }

  /** Copies a development plugin's folder again, as it is now, in place of the copy installed. */
  reload(id: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      if (!record.development) throw new HostError('invalid_params', t('plugins.notDevelopment'))
      const fetched = await this.fetch(record.source)
      return this.installed(await this.put(id, record.source, fetched, record, false))
    })
  }

  /**
   * Looks for a newer version of each plugin from GitHub or the Kettu Marketplace, or of one.
   * A newer version is installed, and the one before kept to roll back to; one that adds a
   * script or asks for more permissions waits for the user instead, with what it adds.
   */
  checkUpdates(only?: string): Promise<InstalledKettuPlugin[]> {
    return this.queued(async () => {
      const file = await this.load()
      const records = only === undefined ? Object.values(file.plugins) : [await this.record(only)]
      for (const record of records) {
        if (record.development) continue
        try {
          await this.update(record, false)
          record.updateError = null
        } catch (error) {
          record.updateError = (error as Error).message
          this.deps.log('warn', `Could not update the plugin ${record.id}: ${logText(error)}`)
        }
      }
      if (records.length > 0) this.save()
      return this.list()
    })
  }

  /** Installs the update that waits (either permission-held or manual-available), once confirmed. */
  applyUpdate(id: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      if (!record.held && !record.availableUpdate)
        throw new HostError('conflict', t('plugins.noUpdate'))
      await this.update(record, true)
      record.updateError = null
      this.save()
      return this.installed(record)
    })
  }

  /**
   * Skips the version that waits: it is not offered again, but stays named on the plugin so the
   * user can restore it; a newer version is offered as usual.
   */
  declineUpdate(id: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      const pending = record.held ?? record.availableUpdate
      if (!pending) throw new HostError('conflict', t('plugins.noUpdate'))
      record.declined = pending.revision
      record.skippedUpdate = {
        version: pending.version,
        revision: pending.revision,
        held: record.held,
        skippedAt: this.now(),
      }
      record.held = null
      record.availableUpdate = null
      this.save()
      return this.installed(record)
    })
  }

  /** Offers a skipped version again, as it waited before it was skipped. */
  restoreUpdate(id: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      const skipped = record.skippedUpdate
      if (!skipped) throw new HostError('conflict', t('plugins.noUpdate'))
      if (record.declined === skipped.revision) record.declined = null
      record.skippedUpdate = null
      if (!record.held && !record.availableUpdate && skipped.revision !== record.revision) {
        if (skipped.held) record.held = skipped.held
        else {
          record.availableUpdate = {
            version: skipped.version,
            revision: skipped.revision,
            foundAt: this.now(),
          }
        }
      }
      this.save()
      return this.installed(record)
    })
  }

  /** Goes back to the version before the last update, which no check then installs again. */
  rollBack(id: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const file = await this.load()
      const record = await this.record(id)
      const { previous } = record
      if (!previous) throw new HostError('conflict', t('plugins.noPrevious'))
      const dir = this.packageDir({ id, dir: previous.dir })
      const pkg = readPackage(await readPackageFolder(dir), this.deps.appVersion)
      await this.recalls.refuse({ ...previous, source: record.source, pkg }, record.recallsAccepted)
      const left = { dir: record.dir, revision: record.revision }
      await this.apply(record, pkg, previous.dir)
      record.revision = previous.revision
      record.previous = null
      record.declined = left.revision
      record.held = null
      record.availableUpdate = null
      this.touch(record)
      await this.recalls.settle(record)
      this.save()
      await this.removePackageDirLocked(id, left.dir, file)
      return this.installed(record)
    })
  }

  /** Resolves the installed package's access digests, reading from disk for legacy persisted records. */
  private async baselineAccessDigests(record: PluginRecord): Promise<PluginAccessDigests | null> {
    if (record.accessDigests) return record.accessDigests
    try {
      const files = await readPackageFolder(this.packageDir(record))
      const pkg = readPackage(files, this.deps.appVersion)
      const digests = computePackageAccessDigests(pkg)
      record.accessDigests = digests
      return digests
    } catch {
      return null
    }
  }

  /**
   * Fetches the source's current version and installs it over `record` when it is newer; with
   * `agreed`, the user answered the update that waited, which is installed unless it grew since.
   */
  private async update(record: PluginRecord, agreed: boolean): Promise<void> {
    if (!agreed && !(await this.moved(record))) return
    const fetched = await this.fetch(record.source)
    if (fetched.revision === record.revision) {
      record.held = null
      record.availableUpdate = null
      return
    }
    if (!agreed && fetched.revision === record.declined) return
    // A newer version than the one skipped is offered as usual, and the skip is done with.
    if (record.skippedUpdate?.revision !== fetched.revision) record.skippedUpdate = null
    const beforeDigests = await this.baselineAccessDigests(record)
    const afterDigests = computePackageAccessDigests(fetched.pkg)
    const added = addedAccess(record.contents, fetched.pkg.contents, {
      before: beforeDigests,
      after: afterDigests,
    })
    const shown = record.held
    const waits =
      added.script || added.permissions.length > 0 || added.servers.length > 0 || added.native
    const serverApproved = (srv: PluginHeldServer): boolean => {
      const prev = (shown?.servers ?? []).find((item) => item.name === srv.name)
      return (
        prev !== undefined &&
        prev.type === srv.type &&
        prev.runs === srv.runs &&
        prev.change === srv.change &&
        prev.digest !== undefined &&
        prev.digest === srv.digest
      )
    }
    const nativeApproved =
      !added.native ||
      (shown?.native === true &&
        shown.nativeDigest !== undefined &&
        shown.nativeDigest === added.nativeDigest)
    const unapproved =
      shown === null ||
      (added.script && !shown.script) ||
      added.permissions.some((item) => !shown.permissions.includes(item)) ||
      added.servers.some((srv) => !serverApproved(srv)) ||
      !nativeApproved
    if (waits && (!agreed || unapproved)) {
      record.held = {
        version: fetched.pkg.contents.version,
        revision: fetched.revision ?? '',
        script: added.script,
        permissions: added.permissions,
        declared: [...fetched.pkg.contents.permissions],
        ...(added.servers.length > 0 ? { servers: added.servers } : {}),
        ...(added.native ? { native: true } : {}),
        ...(added.native && added.nativeDigest ? { nativeDigest: added.nativeDigest } : {}),
        foundAt: shown?.revision === fetched.revision ? shown.foundAt : this.now(),
      }
      record.availableUpdate = null
      this.save()
      if (agreed) throw new HostError('conflict', t('plugins.updateChanged'))
      return
    }
    if (!agreed && this.deps.autoUpdateSafeExtensions?.() === false) {
      const prevAvail = record.availableUpdate ?? null
      record.availableUpdate = {
        version: fetched.pkg.contents.version,
        revision: fetched.revision ?? '',
        foundAt: prevAvail?.revision === fetched.revision ? prevAvail.foundAt : this.now(),
      }
      record.held = null
      this.save()
      return
    }
    await this.put(record.id, record.source, fetched, record, true, !agreed)
    if (record.source.kind === 'kettu' && fetched.revision) {
      this.deps.count?.(record.source.id, fetched.revision, 'update')
    }
  }

  /** Whether the source may have a version other than the one in place, asked cheaply. */
  private async moved(record: PluginRecord): Promise<boolean> {
    const { source } = record
    if (source.kind === 'kettu') {
      const found = await this.deps.listing(source.id)
      if (found.state !== 'listed') return false
      return found.listing.version !== record.revision && found.listing.version !== record.declined
    }
    if (source.kind !== 'github') return false
    const github = githubSource(source.url)
    if (!github) return false
    const head = await branchHead(
      { owner: github.owner, repo: github.repo, branch: github.ref ?? 'HEAD' },
      this.deps.fetch,
    )
    if (head.kind !== 'commit') return true
    return head.commit !== record.revision && head.commit !== record.declined
  }

  /**
   * Writes a fetched package as the plugin's version in place and brings its items in line.
   * With `keep`, the version before stays on disk to roll back to; a failure leaves the plugin
   * as it was, and a first install that fails leaves nothing.
   */
  private async put(
    id: string,
    source: PluginSource,
    fetched: Fetched,
    before: PluginRecord | undefined,
    keep: boolean,
    automatic = false,
    acceptRecall?: string,
  ): Promise<PluginRecord> {
    const accepted = [...(before?.recallsAccepted ?? []), ...(acceptRecall ? [acceptRecall] : [])]
    await this.recalls.refuse({ ...fetched, source }, accepted)
    const was = before ? await this.snapshot(before) : null
    const file = await this.load()
    if (!before && file.pendingRemovals?.includes(id)) {
      try {
        await this.removeDir(this.folderOf(id))
        this.setPendingRemovals(
          file,
          file.pendingRemovals.filter((item) => item !== id),
        )
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not clear previous folder before reinstalling plugin ${id}: ${logText(error)}`,
        )
      }
    }
    const dir = `v-${randomBytes(6).toString('hex')}`
    await this.writePackage(this.packageDir({ id, dir }), fetched.pkg.files)
    const record: PluginRecord = before ?? {
      id,
      source,
      development: source.kind === 'local',
      enabled: true,
      installedAt: this.now(),
      updatedAt: this.now(),
      revision: null,
      origin: null,
      dir,
      contents: fetched.pkg.contents,
      kept: { skills: [], servers: [], workflows: [] },
      skipped: [],
      wasOn: [],
      previous: null,
      held: null,
      availableUpdate: null,
      declined: null,
      updateError: null,
      values: {},
      channelKinds: {},
      status: null,
      toolAgents: 'all',
    }
    try {
      await this.apply(record, fetched.pkg, dir)
    } catch (error) {
      await this.undo(record, was)
      try {
        await this.removeDir(this.packageDir({ id, dir }))
      } catch (cleanupError) {
        this.deps.log(
          'warn',
          `Could not remove failed version folder ${dir} for plugin ${id}: ${logText(cleanupError)}`,
        )
      }
      throw error
    }
    const old = was
      ? {
          dir: was.dir,
          version: was.contents.version,
          revision: record.revision,
          ...(automatic ? { automatic: true } : {}),
        }
      : null
    const stale = record.previous?.dir
    record.previous = keep && old ? old : null
    record.revision = fetched.revision
    record.origin = fetched.origin
    record.held = null
    record.availableUpdate = null
    record.declined = null
    record.skippedUpdate = null
    if (before) this.touch(record)
    else record.updatedAt = this.now()
    if (accepted.length > 0) record.recallsAccepted = [...new Set(accepted)]
    file.plugins[id] = record
    // A version the recall does not name lets go of a plugin the one before kept off.
    await this.recalls.settle(record)
    if (file.pendingRemovals) {
      const nextPending = sanitizePendingRemovals(file.pendingRemovals, file.plugins)
      if (nextPending.length === 0) {
        delete file.pendingRemovals
        this.clearPendingRemovalTimer()
      } else {
        file.pendingRemovals = nextPending
      }
    }
    this.save()
    for (const gone of [stale, record.previous ? undefined : old?.dir]) {
      if (gone && gone !== dir) {
        await this.removePackageDirLocked(id, gone, file)
      }
    }
    return record
  }

  /** Captures a plugin's package pointer and per-item user settings before an update mutates them. */
  private async snapshot(record: PluginRecord): Promise<{
    dir: string
    contents: PluginContents
    skills: Map<string, MarketSkill>
    servers: Map<string, MarketServer>
    wasOn: string[]
    channelKinds: Record<string, PluginNoticeKind[]>
  }> {
    const settings = await this.deps.settings()
    const prefix = `plugin:${record.id}:`
    const keptSkills = new Set(record.kept.skills)
    const keptServers = new Set(record.kept.servers)
    const skills = new Map<string, MarketSkill>()
    for (const item of settings.skills) {
      if (!keptSkills.has(item.id) && !item.id.startsWith(prefix)) continue
      skills.set(item.id, {
        ...item,
        agents: item.agents === 'all' ? 'all' : [...item.agents],
      })
    }
    const servers = new Map<string, MarketServer>()
    for (const item of settings.servers) {
      if (!keptServers.has(item.id) && !item.id.startsWith(prefix)) continue
      servers.set(item.id, {
        ...item,
        agents: item.agents === 'all' ? 'all' : [...item.agents],
      })
    }
    const channelKinds = Object.fromEntries(
      Object.entries(record.channelKinds).map(([channel, kinds]) => [channel, [...kinds]]),
    )
    return {
      dir: record.dir,
      contents: record.contents,
      skills,
      servers,
      wasOn: [...record.wasOn],
      channelKinds,
    }
  }

  /** After a failed change: the version before is applied again, or a first install removed. */
  private async undo(
    record: PluginRecord,
    was: {
      dir: string
      contents: PluginContents
      skills: Map<string, MarketSkill>
      servers: Map<string, MarketServer>
      wasOn: string[]
      channelKinds: Record<string, PluginNoticeKind[]>
    } | null,
  ): Promise<void> {
    try {
      if (was) {
        const files = await readPackageFolder(this.packageDir({ id: record.id, dir: was.dir }))
        await this.apply(record, readPackage(files, this.deps.appVersion), was.dir, was)
        return
      }
      await this.deps.editSettings({
        skills: { remove: record.kept.skills },
        servers: { remove: record.kept.servers },
      })
      await this.deps.workflows.remove(record.id)
      await rm(this.folderOf(record.id), RM_DIR)
    } catch (error) {
      this.deps.log('warn', `Could not undo a change to the plugin ${record.id}: ${logText(error)}`)
    }
  }

  /**
   * Brings the plugin's items in line with the package in `dir`: its skills and servers in the
   * settings' lists, keeping the agents and the switch of each one already there, and its
   * workflows in the library; what the package no longer holds goes. A skill whose name is
   * taken stays out until a later change finds the name free.
   */
  private async apply(
    record: PluginRecord,
    pkg: PluginPackage,
    dir: string,
    restore?: {
      skills: Map<string, MarketSkill>
      servers: Map<string, MarketServer>
      wasOn: string[]
      channelKinds: Record<string, PluginNoticeKind[]>
    },
  ): Promise<void> {
    const { id } = record
    const root = this.packageDir({ id, dir })
    const data = this.dataDir(id)
    await mkdir(data, { recursive: true })
    const settings = await this.deps.settings()
    const { contents } = pkg
    // What a version added while the plugin is off comes on with the plugin, as a new item would.
    const added: string[] = []
    const skills: MarketSkill[] = []
    const skipped = taken(id, contents.skills, settings.skills)
    for (const skill of contents.skills) {
      if (skipped.some((item) => item.name === skill.name)) continue
      const itemId = pluginItemId(id, skill.name)
      const prefix = `${skill.path}/`
      const files = pkg.files
        .filter((file) => file.path.startsWith(prefix))
        .map((file) => ({ ...file, path: file.path.slice(prefix.length) }))
      await this.deps.keepSkill(itemId, skill.name, files)
      const kept = restore?.skills.get(itemId) ?? settings.skills.find((item) => item.id === itemId)
      if (!kept) added.push(itemId)
      skills.push({
        id: itemId,
        name: skill.name,
        description: skill.description,
        source: 'plugin',
        origin: contents.name,
        version: contents.version,
        agents: kept ? (kept.agents === 'all' ? 'all' : [...kept.agents]) : 'all',
        on: kept?.on ?? record.enabled,
      })
    }
    const servers: MarketServer[] = []
    const others = settings.servers.filter((item) => !record.kept.servers.includes(item.id))
    for (const portable of pkg.servers) {
      const itemId = pluginItemId(id, portable.name)
      const kept =
        restore?.servers.get(itemId) ?? settings.servers.find((item) => item.id === itemId)
      if (!kept) added.push(itemId)
      servers.push({
        id: itemId,
        name: kept?.name ?? serverName(portable.name, [...others, ...servers]),
        title: portable.name,
        source: 'plugin',
        version: contents.version,
        spec: serverSpec(portable, root, data),
        agents: kept ? (kept.agents === 'all' ? 'all' : [...kept.agents]) : 'all',
        on: kept?.on ?? record.enabled,
      })
    }
    const gone = (before: readonly string[], now: readonly { id: string }[]): string[] =>
      before.filter((itemId) => !now.some((item) => item.id === itemId))
    await this.deps.editSettings({
      skills: { remove: gone(record.kept.skills, skills), put: skills },
      servers: { remove: gone(record.kept.servers, servers), put: servers },
    })
    record.kept.skills = skills.map((item) => item.id)
    record.skipped = skipped
    record.kept.servers = servers.map((item) => item.id)
    const workflows: string[] = []
    for (const item of contents.workflows) {
      const file = pkg.files.find((entry) => entry.path === item.path)
      if (!file) continue
      workflows.push(
        await this.deps.workflows.install(file.data.toString('utf8'), {
          kind: 'plugin',
          pluginId: id,
          name: item.name,
          plugin: contents.title,
        }),
      )
    }
    await this.deps.workflows.remove(
      id,
      contents.workflows.map((item) => item.name),
    )
    record.kept.workflows = workflows
    record.dir = dir
    record.contents = contents
    record.accessDigests = computePackageAccessDigests(pkg)
    record.fingerprint = fingerprintOf(pkg.files)
    if (restore) {
      record.channelKinds = Object.fromEntries(
        Object.entries(restore.channelKinds).map(([channel, kinds]) => [channel, [...kinds]]),
      )
      record.wasOn = [...restore.wasOn]
    } else {
      // A channel the new version no longer declares takes its picks with it.
      for (const channel of Object.keys(record.channelKinds)) {
        if (!(contents.channels ?? []).some((item) => item.id === channel)) {
          delete record.channelKinds[channel]
        }
      }
      record.wasOn = [
        ...record.wasOn.filter((itemId) =>
          [...record.kept.skills, ...record.kept.servers].includes(itemId),
        ),
        ...(record.enabled ? [] : added),
      ]
    }
  }

  /** A source's package, read and checked. */
  private async fetch(source: PluginSource): Promise<Fetched> {
    if (source.kind === 'local') {
      const info = await stat(source.path).catch(() => null)
      if (!info?.isDirectory()) {
        throw notFound(t('marketSkills.notFolder', { folder: source.path }))
      }
      const files = await readPackageFolder(source.path, PACKAGE_LIMITS, true)
      return { pkg: readPackage(files, this.deps.appVersion), revision: null, origin: null }
    }
    if (source.kind === 'kettu') {
      const { listing, files } = await this.deps.kettu(source.id)
      const copied = files.map((file) => ({ ...file, mode: modeOf(file.data) }))
      return {
        pkg: readPackage(copied, this.deps.appVersion),
        revision: listing.version,
        origin: `@${listing.handle}/${listing.slug}`,
      }
    }
    const github = githubSource(source.url)
    if (!github) throw new HostError('invalid_params', t('marketSkills.needsGithub'))
    try {
      const gz = await downloadTarball(tarballUrl(github), TAR_LIMITS, this.deps.fetch)
      const tarball = await readTarball(gz, TAR_LIMITS)
      const prefix = github.path === '' ? '' : `${github.path}/`
      if (!tarball.files.some((file) => file.path === `${prefix}${MANIFEST_FILE}`)) {
        throw notFound(t('plugins.noPlugin', { url: source.url }))
      }
      // A link in the package's folder refuses it, so nothing is followed out of it.
      const files = folderFiles(tarball, github.path, PACKAGE_LIMITS)
      return {
        pkg: readPackage(files, this.deps.appVersion),
        revision: tarball.commit ?? createHash('sha256').update(gz).digest('hex').slice(0, 40),
        origin: null,
      }
    } catch (error) {
      if (error instanceof HostError) throw error
      throw new HostError('unavailable', (error as Error).message)
    }
  }

  /** Writes a package's files as `dir`, renamed into place only once every file is written. */
  private async writePackage(dir: string, files: readonly PackageFile[]): Promise<void> {
    const partial = path.join(path.dirname(dir), `${PARTIAL}${randomUUID()}`)
    const root = path.resolve(partial)
    try {
      await mkdir(root, { recursive: true })
      for (const file of files) {
        const target = path.resolve(root, ...file.path.split('/'))
        if (!target.startsWith(root + path.sep)) {
          throw refusal(t('plugins.unsafePath', { path: file.path.slice(0, 200) }))
        }
        await mkdir(path.dirname(target), { recursive: true })
        // A bundled program keeps its run bit; nothing else of the source's modes comes along.
        await writeFile(target, file.data, { mode: file.mode & 0o111 ? 0o755 : 0o644 })
      }
      await renameWithRetry(partial, dir)
    } catch (error) {
      try {
        await this.removeDir(partial)
      } catch (cleanupError) {
        this.deps.log(
          'warn',
          `Could not remove partial plugin folder ${path.basename(partial)}: ${logText(cleanupError)}`,
        )
      }
      throw error
    }
  }

  private installed(record: PluginRecord): InstalledKettuPlugin {
    return {
      id: record.id,
      source: record.source,
      development: record.development,
      enabled: record.enabled,
      installedAt: record.installedAt,
      updatedAt: record.updatedAt,
      revision: record.revision,
      origin: record.origin,
      contents: record.contents,
      kept: {
        skills: [...record.kept.skills],
        servers: [...record.kept.servers],
        workflows: [...record.kept.workflows],
      },
      previous: record.previous
        ? {
            version: record.previous.version,
            revision: record.previous.revision,
            ...(record.previous.automatic ? { automatic: true } : {}),
          }
        : null,
      held: record.held,
      availableUpdate: record.availableUpdate ?? null,
      skippedUpdate: record.skippedUpdate ?? null,
      updateError: record.updateError,
      skipped: record.skipped.map((item) => ({ ...item })),
      values: Object.fromEntries(
        record.contents.settings.flatMap((setting) => {
          const value = effectiveSetting(setting, record.values[setting.key])
          return value === null ? [] : [[setting.key, value] as const]
        }),
      ),
      channelKinds: Object.fromEntries(
        Object.entries(record.channelKinds).map(([channel, kinds]) => [channel, [...kinds]]),
      ),
      scriptState:
        record.enabled && record.contents.script
          ? (this.deps.scriptState?.(record.id) ?? 'idle')
          : null,
      status: record.status,
      heldBack: this.deps.heldBack?.(record.id) ?? null,
      toolAgents: record.toolAgents === 'all' ? 'all' : [...record.toolAgents],
      secretsSet: (this.deps.secretsSet?.(record.id) ?? []).filter((key) =>
        record.contents.settings.some((item) => item.key === key && item.type === 'secret'),
      ),
      ...(record.contents.memoryBackend
        ? { activeMemoryLayers: this.deps.activeMemoryLayers?.(record.id) ?? [] }
        : {}),
      recall: this.recalls.view(record),
      ...(record.fingerprint ? { fingerprint: record.fingerprint } : {}),
    }
  }

  private async record(id: string): Promise<PluginRecord> {
    const record = (await this.load()).plugins[id]
    if (!record) throw notFound(t('plugins.notFound'))
    return record
  }

  private queued<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => undefined)
    return next
  }

  /** Moves `updatedAt` forward strictly so rapid updates still advance revisions. */
  private touch(record: PluginRecord): void {
    record.updatedAt = Math.max(this.now(), record.updatedAt + 1)
  }

  private save(): void {
    if (this.data) this.deps.file.save(this.data)
    this.deps.changed()
  }

  load(): Promise<PluginsFile> {
    if (this.data) return Promise.resolve(this.data)
    this.loading ??= this.deps.file.load().then(
      (file) => (this.data = file),
      (error: unknown) => {
        this.deps.log('warn', `Could not read the installed plugins: ${(error as Error).message}`)
        return (this.data = emptyPluginsFile())
      },
    )
    return this.loading
  }
}
