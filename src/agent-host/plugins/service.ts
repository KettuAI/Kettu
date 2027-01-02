// Kettu's plugins on the host: a package is inspected first, which reads it and runs nothing,
// and installed only once the user confirmed what the inspection showed. Each version lives in a
// folder of the plugin's own under the Marketplace's data; its skills and MCP servers go into
// the lists Kettu already keeps and its workflows into the workflow library, each marked with
// the plugin, and leave with it. Commands, roles, themes and templates are kept in the package
// and read from there. A script, its permissions and the views are kept and never run here: the
// plugin host runs a script, from what `scripts` lists.

import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import type { AgentId } from '@shared/agents'
import { sameGitTree } from '@shared/plugin-git'
import type { HostSyncInstalledPlugin, HostSyncPluginItem } from '@shared/config-sync-bridge'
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
  type InstalledKettuPlugin,
  type PluginInstallResult,
  type PluginPlan,
  type PluginResource,
  type PluginSetting,
  type PluginSettingValue,
  type PluginSource,
  type PluginTool,
} from '@shared/plugins'
import type { MemoryLayer } from '@shared/memory'
import { EXTERNAL_QUOTA_LIMITS, type ExternalQuotaSourceState } from '@shared/external-quotas'
import {
  pluginMemoryBackendId,
  type PluginMemoryBackendDecl,
  type PluginMemoryBackendInfo,
  type PluginMemoryBackendState,
} from '@shared/plugin-memory'
import { hostFetch } from '../network'
import type { MarketSkillsService } from '../marketplace/skills'
import type { PluginOrigin, WorkflowLibrary } from '../workflow/library'
import type { PluginPageParts } from '../plugin-runtime/call'
import type { ChosenTarget } from '../plugin-runtime/chosen-place'
import type { InstalledQuotaSource } from '../plugin-runtime/quota-source'
import { emptyRequired, settingFromScalar, settingsForClients } from '@shared/plugin-settings'
import {
  pluginSyncBackendId,
  type PluginSyncBackendDecl,
  type PluginSyncBackendInfo,
} from '@shared/plugin-sync'
import type { PluginControls } from '@shared/plugin-controls'
import type { PluginRefSource } from '@shared/plugin-refs'
import type { PluginNoticeKind } from '@shared/plugin-channels'
import {
  botChannelKey,
  customUrlOrigin,
  type PluginBotChannelDecl,
} from '@shared/plugin-bot-channels'
import type { PluginSlotDecl } from '@shared/plugin-slots'
import type { PluginActionDecl, PluginViewDecl } from '@shared/plugin-views'
import type { InstalledProgramStatus, ProgramFirstStart } from '@shared/plugin-native'
import type { Platform } from '@shared/platform'
import type { ListEdit } from '@shared/settings'
import { HostError, notFound } from '../errors'
import type { Exec } from '../git/exec'
import { t } from '../i18n'
import { logText } from '../localized-error'
import type { DownloadedFile } from '../marketplace/community'
import type { JsonFile, LogFn } from '../storage'
import type { InstalledScript } from '../plugin-runtime/installed'
import type { NativePlugin } from '../plugin-runtime/native-programs'
import { ACCESS_DIGESTS_VERSION, addedAccess, computePackageAccessDigests } from './access'
import { activationOf } from './activation'
import { PluginExtensions } from './added'
import { readAllowances } from './allowances'
import { changedItems, type ChangedItem } from './changes'
import {
  changeChannelKinds,
  changeControls,
  changeToolAgents,
  controlsOf,
  PluginChoices,
  recheckApproval,
} from './controls'
import {
  applyLocalManifestRefresh,
  buildHeldUpdate,
  hasAddedAccess,
  isUnapprovedAccess,
  refreshStaleManifests,
} from './manifest-refresh'
import { declaresLocalServer } from './local-servers'
import { taken } from './marketplace'
import { serverSpec } from './mcp'
import { addressOf, requiredPlans, requirementsOf } from './requirements'
import {
  checkGitUpdates,
  hasPluginSourceMoved,
  reviewedGitUpdate,
  shouldCheckPluginUpdate,
} from './update-check'
import {
  chosenOf,
  keepChosen,
  keepValue,
  reachOf,
  settingTargetError,
  wholePath,
  type SettingTargets,
} from './setting-targets'
import { readPackage, readPackageFolder, type PackageFile, type PluginPackage } from './package'
import { intactPackage, writePackage, type UnpackedArchives } from './local-package'
import { installRevision, pluginId } from './plugin-id'
import { recoveryItems, keepRecoveredAccess, type RecoveryItems } from './git-recovery'
import {
  applySwitches,
  deferDynamicAccess,
  itemAccess,
  keepRemovedSettings,
  registrationAccess,
  serverSwitch,
  settingsForRollback,
  type ItemSettings,
} from './install-undo'
import { fetchPackage, type Fetched } from './repository'
import { ProgramNeeded, ProgramShelf } from './program-shelf'
import { fingerprintOf, RecallHold, type RecallSource } from './recall-hold'
import {
  emptyPluginsFile,
  foldersOf,
  newRecord,
  parsePendingRemoval,
  sanitizePendingRemovals,
  type KeptProgram,
  type PluginAccessDigests,
  type PluginRecord,
  type PluginsFile,
} from './store'
import { updateSends, updateSendsOf } from './update-channels'
import { PluginSync, type PluginSyncResult } from './sync'

export { pluginId }

/** How long an inspected package waits for Install, and how many wait at once. */
const PLAN_MS = 15 * 60_000
const MAX_PLANS = 4
const FIRST_CHECK_MS = 60_000
export const UPDATE_CHECK_MS = 6 * 60 * 60_000
/** The most programs one change fetches: its own, and those of the plugins it installs with it. */
const MAX_FETCHES = 10
const RM_DIR = { recursive: true, force: true, maxRetries: 4, retryDelay: 50 } as const
const PENDING_REMOVAL_RETRY_MS = 5_000
const PENDING_REMOVAL_MAX_ATTEMPTS = 6
/** How long an uninstalled plugin's folder and secrets are kept so Undo can bring it back whole. */
export const UNINSTALL_UNDO_MS = 10 * 60_000
/** The lists of the host's settings a plugin's skills and servers are kept in. */
export interface PluginSettings {
  skills: readonly MarketSkill[]
  servers: readonly MarketServer[]
}

export interface PluginsDeps {
  userDataPath: string
  file: Pick<JsonFile<PluginsFile>, 'load' | 'save' | 'flush'> &
    Partial<Pick<JsonFile<PluginsFile>, 'flushWritten' | 'readOnly'>>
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
  recovery?: {
    skills: Pick<MarketSkillsService, 'recoverPluginSkills'>
    workflows: Pick<WorkflowLibrary, 'recoverPlugin'>
  }
  workflows: {
    /** Writes a plugin's workflow, unapproved unless its text is the one approved; gives its id. */
    install(text: string, origin: PluginOrigin): Promise<string>
    /** Removes the plugin's workflows, but for those named in `keep`. */
    remove(pluginId: string, keep?: readonly string[]): Promise<void>
    /** A plugin was turned on or off, which its workflows follow. */
    changed(): void
  }
  /** A plugin listing of the Kettu Marketplace, its current version downloaded and checked. */
  kettu(id: string): Promise<{ listing: MarketListing; files: DownloadedFile[] }>
  /** The id of the plugin listing a publisher has under a name; null when there is none. */
  listingNamed?(publisher: string, name: string): Promise<string | null>
  listing(id: string): Promise<CommunityListing>
  /** Counts an install or update of a listing's version. */
  count?(id: string, version: string, reason: 'install' | 'update'): void
  changed(): void
  /** What a plugin's script is doing in the plugin host. */
  scriptState?(pluginId: string): 'idle' | 'active' | 'disabled'
  /** What the parts of the plugin API add to a plugin's page. */
  page?(pluginId: string): PluginPageParts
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
  /** What a setting may point to on this computer; without it nothing is looked up. */
  settingTargets?: SettingTargets
  /** A setting of a plugin was set, which its script is told of when it is loaded. */
  settingChanged?(pluginId: string, key: string): void | Promise<void>
  /** Whether low-risk unchanged-permission updates should auto-install; defaults to true. */
  autoUpdateSafeExtensions?(): boolean
  exec?: Exec
  fetch?: typeof fetch
  /** The unpacked copies of the .zip archives plugins are installed from. */
  unpacked?: UnpackedArchives
  now?: () => number
  platform?: Platform
  /** Removes a plugin directory recursively; defaults to `fs/promises` `rm` with retries. */
  removeDir?(dir: string): Promise<void>
  /** The recalls of malicious plugins, which installing and turning on ask first. */
  recalls?: RecallSource
  /** Whether the desktop app runs the host, on whose computer a program can show itself. */
  desktop?: boolean
  arch?: string
  /** What the plugin's own program does now; null for one that brings none or is off. */
  program?(pluginId: string): Pick<InstalledProgramStatus, 'state' | 'problem'> | null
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
  localSecrets?: boolean
  pluginId: string
  pluginName: string
  pluginTitle: string
  pluginIcon: string | null
  channel: PluginBotChannelDecl
  permissions: readonly string[]
  missingRequiredSettings: string[]
  /** Whether an update of the plugin that waits can send where this version only answers. */
  updateSends?: boolean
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

type UninstallOptions = { undoable?: boolean; undoInstall?: string }

interface Plan extends Fetched {
  source: PluginSource
  at: number
  /** The plan of the plugin that needs this one, whose answer this one goes with. */
  of: string | null
}

/** What a plugin was before a change, which goes back when the change fails. */
interface PluginSnapshot extends Pick<
  PluginRecord,
  | 'dir'
  | 'contents'
  | 'wasOn'
  | 'channelKinds'
  | 'added'
  | 'enabled'
  | 'program'
  | 'recall'
  | 'recallsAccepted'
> {
  skills: Map<string, MarketSkill>
  servers: Map<string, MarketServer>
}

export class PluginsService {
  private data: PluginsFile | null = null
  readonly choices = new PluginChoices((id) => this.data?.plugins[id])
  private loading: Promise<PluginsFile> | null = null
  private loadFailed = false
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
      was: PluginSnapshot
      timer: ReturnType<typeof setTimeout> | null
    }
  >()
  /** Changes that may install a plugin and are not done yet, their downloads included. */
  private changing = 0
  private readonly now: () => number
  private readonly platform: Platform
  private readonly recalls: RecallHold
  /** What the plugins' scripts add while they run. */
  readonly extensions: PluginExtensions
  private readonly synced: PluginSync<Fetched>
  private readonly shelf: ProgramShelf

  constructor(private readonly deps: PluginsDeps) {
    this.now = deps.now ?? Date.now
    this.platform = deps.platform ?? (process.platform as Platform)
    this.shelf = new ProgramShelf({
      root: this.root,
      computer: {
        platform: this.platform,
        arch: deps.arch ?? process.arch,
        desktop: deps.desktop === true,
      },
      fetch: deps.fetch ?? hostFetch,
      log: deps.log,
    })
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
    this.extensions = new PluginExtensions(deps, {
      queued: (run) => this.queued(run),
      readRecord: (id) => this.readRecord(id),
      record: (id) => this.record(id),
      folderOf: (id) => this.folderOf(id),
      packageDir: (record) => this.packageDir(record),
      dataDir: (id) => this.dataDir(id),
      save: () => this.save(),
    })
    this.synced = new PluginSync(deps, {
      load: () => this.inventory(),
      installed: (record) => this.installed(record),
      packageDir: (record) => this.packageDir(record),
      idOf: (source) => pluginId(source, this.platform),
      fetch: (source) => fetchPackage(source, deps),
      put: (id, source, fetched) => this.put(id, source, fetched, undefined, false),
      setEnabled: (record, enabled) => this.setEnabledLocked(record, enabled),
      uninstall: (id) => this.uninstallLocked(id),
      changed: async (record, settings) => {
        this.touch(record)
        for (const key of settings) await this.deps.settingChanged?.(record.id, key)
        this.save()
      },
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
  dataDir(id: string): string {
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
    this.clearPendingRemovalTimer()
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
    return this.installed(await this.readRecord(id))
  }

  /** A plugin's title for the thread's lines; null when it is not installed. */
  titleOf(id: string, locale?: string): string | null {
    const { title = null, titles = {} } = this.data?.plugins[id]?.contents ?? {}
    return title === null || locale === undefined ? title : pluginText(titles, title, locale)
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

  /** Whether a kept MCP server is at the address on this computer that its plugin declares. */
  declaresLocal(server: MarketServer): boolean {
    return declaresLocalServer(server, this.data?.plugins ?? {})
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
        revision: installRevision(record),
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
              activation: activationOf(record.contents),
              // Track only the installed package copy so setting changes deliver
              // `settings.changed` without unloading and restarting a running script.
              revision: `${record.dir}:${record.contents.script.entry}`,
              permissions: [...record.contents.permissions],
            },
          ]
        : [],
    )
  }

  /** The plugins that are on and bring a program, whether or not it runs on this computer. */
  nativePlugins(): NativePlugin[] {
    return Object.values(this.data?.plugins ?? {}).flatMap(({ id, enabled, dir, contents }) =>
      enabled && contents.programs
        ? [
            {
              id,
              revision: dir,
              start: contents.programs.start,
              script: contents.script !== null,
              bar: this.shelf.bar(contents.programs),
            },
          ]
        : [],
    )
  }

  /**
   * The program of a plugin that is on, once all of it was found to be what was checked when it
   * was downloaded. One that is not is downloaded again, by the hash the user agreed to.
   */
  async readyProgram(id: string): Promise<{ file: string; app: boolean; cwd: string }> {
    const cwd = this.dataDir(id)
    const find = async (): Promise<{ file: string; app: boolean } | null> => {
      const record = await this.readRecord(id)
      const { programs } = record.contents
      if (!record.enabled || !programs) throw notFound(t('plugins.notFound'))
      return this.shelf.ready(programs, this.folderOf(id), record.program)
    }
    const found = await find()
    if (found) return { ...found, cwd }
    const record = await this.record(id)
    // Its author changes it in the folder, and the user agreed to what was there at the time.
    if (this.shelf.fromFolder(record.contents.programs)) {
      throw new HostError('conflict', t('plugins.program.changed'))
    }
    this.deps.log('warn', `The program of ${id} is not what was checked; it is downloaded again`)
    await this.withProgram(async () => {
      const current = await this.record(id)
      const left = current.program
      const had = [left, current.previous?.program]
      current.program = (await this.takeProgram(current, had)) ?? undefined
      this.save()
      await this.dropPrograms(current, [left])
    })
    const again = await find()
    if (!again) throw new HostError('unavailable', t('plugins.program.notWritten'))
    return { ...again, cwd }
  }

  /** What macOS does when the plugin's program is first opened; null once it has run. */
  programFirstStart(id: string): ProgramFirstStart | null {
    return this.data?.plugins[id]?.program?.firstStart ?? null
  }

  programRan(id: string): void {
    if (this.deps.file.readOnly) return
    const program = this.data?.plugins[id]?.program
    if (!program?.firstStart) return
    program.firstStart = null
    this.save()
  }

  /** The program for a version of the plugin; throws `ProgramNeeded` when it must be fetched. */
  private takeProgram(
    record: Pick<PluginRecord, 'id' | 'source' | 'contents'>,
    had: readonly (KeptProgram | null | undefined)[],
  ): Promise<KeptProgram | null> {
    return this.shelf.take(...this.wantedProgram(record), had)
  }

  /** The programs a version brings, the plugin's folder, and the one it is being written in. */
  private wantedProgram({
    id,
    source,
    contents,
  }: Pick<PluginRecord, 'id' | 'source' | 'contents'>): [
    PluginRecord['contents']['programs'],
    string,
    string | null,
  ] {
    return [contents.programs, this.folderOf(id), source.kind === 'local' ? source.path : null]
  }

  /** Removes programs that neither the version in place nor the one before needs. */
  private async dropPrograms(
    record: PluginRecord,
    left: readonly (KeptProgram | null | undefined)[],
  ): Promise<void> {
    const file = await this.load()
    const needed = [record.program?.dir, record.previous?.program?.dir]
    for (const dir of new Set(left.map((program) => program?.dir))) {
      if (dir && !needed.includes(dir)) await this.removePackageDirLocked(record.id, dir, file)
    }
  }

  /**
   * Makes a change in turn, and again after a program it needs was fetched: a download can take
   * minutes, in which every other change goes on, a recall first of all.
   */
  private async withProgram<T>(change: () => Promise<T>): Promise<T> {
    const fetched: ProgramNeeded[] = []
    this.changing++
    try {
      for (;;) {
        try {
          return await this.queued(change)
        } catch (error) {
          if (!(error instanceof ProgramNeeded) || fetched.length >= MAX_FETCHES) throw error
          fetched.push(error)
          await this.shelf.fetch(error)
        }
      }
    } finally {
      this.changing--
      // One that no change took is of no use any more.
      for (const needed of fetched) await this.shelf.release(needed)
    }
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
    return this.edit(id, (record) => changeToolAgents(record, agents))
  }

  /** Changes what the user decides about the plugin on its page. */
  setControls(id: string, change: Partial<PluginControls>): Promise<InstalledKettuPlugin> {
    return this.edit(id, (record) => changeControls(record, change))
  }

  /** Changes a record with `by`, which says whether it did. */
  private edit(id: string, by: (record: PluginRecord) => boolean): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      if (by(record)) this.save()
      return this.installed(record)
    })
  }

  /** Whether the local network may reach what the plugin listens on. */
  listensOnLan(id: string): boolean {
    return this.data?.plugins[id]?.listenLan === true
  }

  setListenLan(id: string, open: boolean): Promise<void> {
    return this.queued(async () => {
      const record = await this.record(id)
      record.listenLan = open
      this.save()
    })
  }

  /**
   * The line a plugin's script sets about itself, or null to clear it; Kettu's own judgment of the
   * plugin's state never reads it. Throws for a text that is not one line of plain text.
   */
  setStatus(id: string, value: unknown): void {
    this.requireWritable()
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
        const missingRequiredSettings = this.missing(record).map((setting) => setting.key)
        return (record.contents.botChannels ?? []).map((channel) => ({
          channelKey: botChannelKey(record.id, channel.id),
          localSecrets: record.source.kind === 'git',
          pluginId: record.id,
          pluginName: record.contents.name,
          pluginTitle: record.contents.title,
          pluginIcon: record.contents.icon,
          channel,
          permissions: [...record.contents.permissions],
          missingRequiredSettings,
          updateSends: updateSends(record, channel.id),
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
    return this.missing(record).length > 0 ? 'needs_setup' : 'ready'
  }

  /** The required settings of a plugin that show and are empty. */
  private missing(record: PluginRecord): PluginSetting[] {
    const secrets = this.deps.secretsSet?.(record.id) ?? []
    return emptyRequired(record.contents.settings, record.values, secrets)
  }

  /** Every installed plugin as it is kept, for the parts of the plugin API. */
  records(): readonly Readonly<PluginRecord>[] {
    return Object.values(this.data?.plugins ?? {})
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
    return this.edit(id, (record) => changeChannelKinds(record, channel, kinds))
  }

  /** What a setting of the plugin holds now, for its script; a secret is kept elsewhere. */
  settingValue(id: string, key: string): PluginSettingValue {
    const record = this.data?.plugins[id]
    const setting = record?.contents.settings.find((item) => item.key === key)
    if (!record || !setting || setting.type === 'secret') {
      throw new Error(`The plugin declares no setting "${key.slice(0, 100)}" besides its secrets`)
    }
    const value = effectiveSetting(setting, record.values[key])
    const path = setting.type === 'folder' || setting.type === 'file'
    return path && this.deps.settingTargets
      ? wholePath(value as string, this.deps.settingTargets.homeDir)
      : value
  }

  /** What a `folder` or `file` setting of the plugin holds, for its file calls. */
  chosen(id: string, key: string): ChosenTarget {
    return chosenOf(this.data?.plugins[id], key, this.deps.settingTargets?.homeDir ?? '')
  }

  /** What a plugin keeps in its settings record, declared now or not, its secrets aside. */
  storedValues(id: string): Readonly<Record<string, unknown>> {
    return this.data?.plugins[id]?.values ?? {}
  }

  /** A Git secret remains identifiable even when the plugin inventory is lost. */
  secretId(id: string): string {
    return this.data?.plugins[id]?.source.kind === 'git' ? `git:${id}` : id
  }

  /** Whether the plugin declares a secret under this key. */
  declaresSecret(id: string, key: string): boolean {
    return (
      this.data?.plugins[id]?.contents.settings.some(
        (item) => item.key === key && item.type === 'secret',
      ) ?? false
    )
  }

  /** Whether the plugin is on and declares a secret under this key, so its servers may get it. */
  usesSecret(id: string, key: string): boolean {
    return this.data?.plugins[id]?.enabled === true && this.declaresSecret(id, key)
  }

  /** Sets a setting that is not a secret, to a value its declaration takes. */
  setSetting(id: string, key: string, value: unknown): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const record = await this.record(id)
      const setting = record.contents.settings.find((item) => item.key === key)
      if (!setting) throw new HostError('invalid_params', t('plugins.noSetting', { key }))
      const checked = checkSetting(setting, value)
      if ('error' in checked) throw new HostError('invalid_params', checked.error)
      const targets = this.deps.settingTargets
      const wrong = targets && (await settingTargetError(setting, checked.value, targets))
      if (wrong) throw new HostError('invalid_params', wrong)
      const moved = targets ? await keepChosen(record, setting, checked.value, targets) : false
      if (keepValue(record, setting, checked.value) || moved) {
        this.touch(record)
        await this.deps.settingChanged?.(id, key)
        this.save()
      }
      return this.installed(record)
    })
  }

  /** The same for a value from the settings tools agents have, which carry only plain ones. */
  async setSettingScalar(id: string, key: string, value: unknown): Promise<void> {
    const setting = (await this.record(id)).contents.settings.find((item) => item.key === key)
    const read = setting && settingFromScalar(setting, value)
    await this.setSetting(id, key, read && 'value' in read ? read.value : value)
  }

  /** Records that a plugin's secret changed so views and link cards refresh. */
  secretChanged(id: string): Promise<InstalledKettuPlugin | null> {
    return this.queued(async () => {
      const record = (await this.load()).plugins[id]
      if (!record || this.deps.file.readOnly) return null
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
        [
          ...record.contents[kind].map((item) => ({
            ...item,
            file: path.join(this.packageDir(record), ...item.path.split('/')),
          })),
          ...(kind === 'commands' ? this.extensions.commands(record) : []),
        ].map((item) => ({
          ...item,
          pluginId: record.id,
          pluginName: record.contents.name,
          plugin: record.contents.title,
        })),
      )
  }

  /**
   * Reads a source's package and says what it holds and would run. Fetching it is all that
   * happens: nothing is written into the host's data and nothing of it runs.
   */
  async inspect(source: PluginSource): Promise<PluginPlan> {
    const plan = await this.plan(source, null)
    const { contents } = this.plans.get(plan.token)!.pkg
    const requires = await requiredPlans(
      addressOf({ source, origin: this.plans.get(plan.token)!.origin, contents }),
      contents.requires ?? [],
      {
        records: Object.values((await this.load()).plugins),
        listing: async (publisher, name) =>
          (await this.deps.listingNamed?.(publisher, name)) ?? null,
        read: async (needed) => {
          const read = await this.plan(needed, plan.token)
          if (read.recall) throw new Error('it was recalled')
          return read
        },
        failed: (name, error) =>
          this.deps.log(
            'warn',
            `Could not read ${name}, which ${contents.name} needs: ${logText(error)}`,
          ),
      },
    )
    return requires.length > 0 ? { ...plan, requires } : plan
  }

  /** Fetches a package and holds it for the user's answer, or for that of the plan it goes with. */
  private async plan(asked: PluginSource, of: string | null): Promise<PluginPlan> {
    const file = await this.inventory()
    const [fetched] = await Promise.all([
      fetchPackage(asked, this.deps),
      this.deps.recalls?.fresh(),
    ])
    const source = fetched.source ?? asked
    const id = pluginId(source, this.platform)
    const token = randomUUID()
    for (const [key, plan] of this.plans) {
      if (this.now() - plan.at >= PLAN_MS) this.plans.delete(key)
    }
    const open = [...this.plans].filter(([, plan]) => plan.of === null).map(([key]) => key)
    if (of === null) {
      for (const key of open.slice(0, Math.max(0, open.length - MAX_PLANS + 1))) this.discard(key)
    }
    this.plans.set(token, { ...fetched, source, at: this.now(), of })
    const { skills } = await this.deps.settings()
    const { programs } = fetched.pkg.contents
    return {
      token,
      source,
      ...(source.kind === 'git' ? { commit: fetched.revision?.split(':')[0] } : {}),
      contents: settingsForClients(fetched.pkg.contents),
      replaces: file.plugins[id] ? id : null,
      // Older clients keep Install off for any reason given here.
      blocked: null,
      skipped: taken(id, fetched.pkg.contents.skills, skills),
      recall: this.recalls.named({ ...fetched, source }, file.plugins[id]?.recallsAccepted),
      ...(programs ? { program: this.shelf.planned(programs, fetched.listed) } : {}),
    }
  }

  /** What an inspected package would add to the plugin in place, or change: see `changedItems`. */
  async changes(token: string): Promise<ChangedItem[]> {
    const plan = this.held(token, this.now())
    const record = (await this.load()).plugins[pluginId(plan.source, this.platform)]
    // One whose files cannot be read counts as holding none of it.
    const files = record && (await readPackageFolder(this.packageDir(record)).catch(() => null))
    return changedItems(record && files ? { contents: record.contents, files } : null, plan.pkg)
  }

  /** Forgets an inspected package the user did not install, with those it needs. */
  discard(token: string): void {
    this.plans.delete(token)
    for (const [key, plan] of this.plans) if (plan.of === token) this.plans.delete(key)
  }

  /** Install the inspected package after any approved dependencies. A recall needs explicit consent. */
  install(
    token: string,
    acceptRecall?: string,
    required: readonly string[] = [],
  ): Promise<PluginInstallResult> {
    const asked = this.now()
    return this.withProgram(async () => {
      this.held(token, asked)
      for (const each of required) {
        if (this.held(each, asked).of !== token) throw notFound(t('plugins.noPlan'))
      }
      const needed = [...required].reverse()
      // Every program is here before the first plugin changes: one that fails leaves all as it was.
      for (const each of needed) await this.expectProgram(this.held(each, asked))
      if (needed.length > 0) await this.expectProgram(this.held(token, asked), acceptRecall)
      for (const each of needed) await this.installHeld(each, asked)
      const plugin = await this.installHeld(token, asked, acceptRecall)
      this.discard(token)
      return plugin
    })
  }

  private held(token: string, at: number): Plan {
    const plan = this.plans.get(token)
    if (plan && at - plan.at < PLAN_MS) return plan
    this.discard(token)
    throw notFound(t('plugins.noPlan'))
  }

  private async installHeld(
    token: string,
    asked: number,
    acceptRecall?: string,
  ): Promise<PluginInstallResult> {
    const plan = this.held(token, asked)
    const id = pluginId(plan.source, this.platform)
    const file = await this.inventory()
    const before = file.plugins[id]
    const keep = plan.source.kind === 'git'
    const repair = keep && before && sameGitTree(before.revision, plan.revision)
    if (repair && (await intactPackage(this.packageDir(before), plan.pkg.files))) {
      const accepted = await this.refuseRecalled(plan.source, plan, before, acceptRecall)
      if (acceptRecall) before.recallsAccepted = [...new Set(accepted)]
      if ((await this.recalls.settle(before)) || acceptRecall) this.save()
      this.plans.delete(token)
      return this.installed(before)
    }
    const listed = !!file.recovering?.includes(id)
    const canUndo = keep && !repair && !this.trash.has(id)
    const prior =
      listed || (canUndo && !before && !file.pendingRemovals?.includes(id))
        ? await recoveryItems(id, this.folderOf(id), await this.deps.settings(), listed)
        : undefined
    const record = await this.put(id, plan.source, plan, before, keep, false, acceptRecall, prior)
    this.plans.delete(token)
    if (plan.source.kind === 'kettu' && record.revision) {
      this.deps.count?.(plan.source.id, record.revision, before ? 'update' : 'install')
    }
    const plugin = this.installed(record)
    if (prior) return { ...plugin, recovered: true }
    return canUndo ? { ...plugin, undoInstall: installRevision(record) } : plugin
  }

  /** Throws `ProgramNeeded` while the program of a package that may be installed is not here. */
  private async expectProgram(plan: Plan, acceptRecall?: string): Promise<void> {
    const { source } = plan
    const id = pluginId(source, this.platform)
    const before = (await this.load()).plugins[id]
    await this.refuseRecalled(source, plan, before, acceptRecall)
    await this.shelf.expect(...this.wantedProgram({ id, source, contents: plan.pkg.contents }), [
      before?.program,
      before?.previous?.program,
    ])
  }

  /** Undo keeps the folder, data and secrets until UNINSTALL_UNDO_MS or a host restart. */
  uninstall(id: string, options?: UninstallOptions): Promise<void> {
    return this.queued(() => this.uninstallLocked(id, options))
  }

  /** Runs uninstall under the serial queue lock for both direct uninstall and sync removal. */
  private async uninstallLocked(id: string, options: UninstallOptions = {}): Promise<void> {
    const { undoable, undoInstall } = options
    const file = await this.inventory()
    const record = await this.record(id, undoInstall)
    if (undoInstall && record.previous) throw new HostError('conflict', t('plugins.installChanged'))
    const was = undoable ? await this.snapshot(record) : null
    await this.deps.editSettings({
      skills: { remove: record.kept.skills },
      servers: { remove: record.kept.servers },
    })
    await this.deps.workflows.remove(id)
    // Remove the persisted record and stop/clean up the runtime before touching the folder on
    // disk so a file lock (such as EBUSY/EPERM on Windows) never leaves the plugin half-uninstalled.
    delete file.plugins[id]
    if (was) {
      this.dropTrash(id)
      this.trash.set(id, { record, was, timer: this.purgeLater(id) })
      if (!file.pendingRemovals?.includes(id)) {
        this.setPendingRemovals(file, [...(file.pendingRemovals ?? []), id])
      }
    }
    this.save()
    await this.deps.removed?.(id, { keepSecrets: was !== null })
    if (!was) await this.removePluginFolderLocked(id, file)
  }

  /** Whether an uninstalled plugin can still be brought back. */
  restorable(id: string): boolean {
    return this.trash.has(id)
  }

  /**
   * Brings back a plugin uninstalled within `UNINSTALL_UNDO_MS`, its items as they were. A failure
   * leaves it uninstalled, and Undo there for the rest of its time.
   */
  restore(id: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const entry = this.trash.get(id)
      if (!entry) throw new HostError('conflict', t('plugins.noRestore'))
      const file = await this.load()
      if (file.plugins[id]) throw new HostError('conflict', t('plugins.noRestore'))
      const { was } = entry
      // A copy, so that the next Undo starts from what this one did.
      const record = structuredClone(entry.record)
      const files = await readPackageFolder(this.packageDir(record))
      const pkg = readPackage(files, this.deps.appVersion)
      try {
        await this.apply(record, pkg, was.dir, was)
      } catch (error) {
        await this.undo(record, null)
        throw error
      }
      this.dropTrash(id)
      file.plugins[id] = record
      if (file.pendingRemovals?.includes(id)) {
        this.setPendingRemovals(
          file,
          file.pendingRemovals.filter((item) => item !== id),
        )
      }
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

  /**
   * Starts the time Undo has. When it runs out while a change may be installing the plugin again,
   * which can take a download's time, it starts over: what is kept is that install's if it
   * succeeds, and Undo's if it fails.
   */
  private purgeLater(id: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const entry = this.trash.get(id)
      if (entry && this.changing > 0) entry.timer = this.purgeLater(id)
      else void this.purge(id)
    }, UNINSTALL_UNDO_MS)
    timer.unref?.()
    return timer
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
      if (this.deps.file.readOnly) return
      const pending = file.pendingRemovals
      if (!pending || pending.length === 0) {
        this.pendingRemovalAttempts = 0
        return
      }
      // The disk inventory can still refer to the former Git version or its program.
      const git = pending.some((entry) => {
        const target = parsePendingRemoval(entry)
        return target?.kind === 'version' && file.plugins[target.id]?.source.kind === 'git'
      })
      if (git && (await this.deps.file.flushWritten?.()) === false)
        return this.schedulePendingRemovalRetry()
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
        if (record && foldersOf(record).includes(target.dir)) continue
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
      if (remaining.length) this.schedulePendingRemovalRetry()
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

  private setPendingRemovals(file: PluginsFile, entries: readonly string[]): void {
    const next = sanitizePendingRemovals(entries, file.plugins)
    const prev = file.pendingRemovals ?? []
    if (next.length === prev.length && next.every((item, index) => item === prev[index])) return
    if (next.length === 0) {
      delete file.pendingRemovals
      this.clearPendingRemovalTimer()
    } else {
      file.pendingRemovals = next
    }
    this.deps.file.save(file)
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
  async setEnabled(
    id: string,
    enabled: boolean,
    acceptRecall?: string,
  ): Promise<InstalledKettuPlugin> {
    let reEnabled = false
    const result = await this.withProgram(async () => {
      const record = await this.record(id)
      const was = await this.snapshot(record)
      try {
        if (enabled) {
          await this.recalls.agree(record, acceptRecall)
          // One from a folder stays what the user agreed to until the plugin is reloaded.
          if (!this.shelf.fromFolder(record.contents.programs)) {
            record.program = (await this.takeProgram(record, [was.program])) ?? undefined
          }
        }
        const changed = await this.setEnabledLocked(record, enabled)
        const replaced = record.program?.dir !== was.program?.dir
        if (changed || replaced) this.save()
        // The file on disk names the program before until then, which goes only after it.
        if (replaced && (await this.deps.file.flushWritten?.()) === false) {
          throw new HostError('unavailable', t('plugins.notSaved'))
        }
        if (enabled && changed && !record.development) reEnabled = true
      } catch (error) {
        await this.switchBack(record, was)
        throw error
      }
      await this.dropPrograms(record, [was.program])
      return this.installed(record)
    })
    if (reEnabled && !this.stopped && this.timers.length > 0) {
      void this.checkUpdates(id).catch((error: unknown) => {
        this.deps.log('warn', `Could not check the plugin ${id} for updates: ${logText(error)}`)
      })
    }
    return result
  }

  /** After a failed turn-on or turn-off: the record, its items and its program are as before. */
  private async switchBack(record: PluginRecord, was: PluginSnapshot): Promise<void> {
    const { program } = record
    const switched = record.enabled !== was.enabled
    record.enabled = was.enabled
    record.program = was.program
    record.wasOn = was.wasOn
    if (was.recall) record.recall = was.recall
    else delete record.recall
    if (was.recallsAccepted) record.recallsAccepted = was.recallsAccepted
    else delete record.recallsAccepted
    if (switched) {
      try {
        await this.deps.editSettings({
          skills: { put: [...was.skills.values()] },
          servers: { put: [...was.servers.values()] },
        })
      } catch (error) {
        this.deps.log('warn', `Could not switch back the items of ${record.id}: ${logText(error)}`)
      }
      this.deps.workflows.changed()
    }
    if (switched || program?.dir !== was.program?.dir) this.save()
    await this.dropPrograms(record, [program])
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
    const items: string[] = []
    const switched = <T extends MarketSkill | MarketServer>(
      list: readonly T[],
      own: string[],
    ): T[] =>
      list.flatMap((item) => {
        const key = 'spec' in item ? serverSwitch(record, item.id) : item.id
        if (!own.includes(item.id) || !(enabled ? record.wasOn.includes(key) : item.on)) return []
        items.push(key)
        return [{ ...item, on: enabled }]
      })
    const skills = switched(settings.skills, record.kept.skills)
    const servers = switched(settings.servers, record.kept.servers)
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
    if (this.deps.file.readOnly) return this.holdRecalled()
    return this.queued(async () => {
      const file = await this.load()
      let changed = false
      for (const record of Object.values(file.plugins)) {
        if (await this.recalls.settle(record)) changed = true
      }
      if (changed) this.save()
    })
  }

  /**
   * Turns off at once what the list names, before any script or program starts. What else a recall
   * does waits for the owner of the settings, and comes with `applyRecalls`.
   */
  holdRecalled(): Promise<void> {
    return this.queued(async () => {
      const records = Object.values((await this.load()).plugins)
      if (!(await this.recalls.holdBack(records, (record) => this.touch(record)))) return
      this.deps.workflows.changed()
      this.save()
    })
  }

  /** Whether a recall keeps any plugin off. */
  anyRecalled(): boolean {
    return Object.values(this.data?.plugins ?? {}).some((record) => record.recall !== undefined)
  }

  heldRecall(id: string) {
    return this.data?.plugins[id]?.recall
  }

  /** The fingerprint of the package in place, which names a plugin that no listing names. */
  async fingerprint(id: string): Promise<string> {
    return this.recalls.fingerprint(await this.readRecord(id))
  }

  /** The plugins as the sync of the user's settings carries them to other computers. */
  listForSync(missing?: string[]): Promise<HostSyncInstalledPlugin[]> {
    return this.synced.list(missing)
  }

  /** Installs or changes a plugin as another computer of the user's has it. */
  syncUpsert(item: HostSyncPluginItem): Promise<PluginSyncResult> {
    return this.withProgram(() => this.synced.upsert(item))
  }

  /** Uninstalls a plugin the user removed on another computer. */
  syncRemove(stableId: string): Promise<{ removed: boolean; warning?: string }> {
    return this.queued(() => this.synced.remove(stableId))
  }

  /** Copies a development plugin's folder again, as it is now, in place of the copy installed. */
  reload(id: string): Promise<InstalledKettuPlugin> {
    return this.withProgram(async () => {
      const record = await this.record(id)
      if (!record.development) throw new HostError('invalid_params', t('plugins.notDevelopment'))
      const fetched = await fetchPackage(record.source, this.deps)
      return this.installed(await this.put(id, record.source, fetched, record, false))
    })
  }

  /** Git updates and new privileges wait for confirmation. Keep the prior version for rollback. */
  async checkUpdates(only?: string): Promise<InstalledKettuPlugin[]> {
    const waiting: { id: string; needed: ProgramNeeded }[] = []
    const git: PluginRecord[] = []
    await this.queued(async () => {
      const all =
        only === undefined
          ? Object.values((await this.inventory()).plugins)
          : [await this.record(only)]
      const records = all.filter((record) => shouldCheckPluginUpdate(record, only))
      for (const record of records) {
        if (record.source.kind === 'git') {
          git.push(record)
          continue
        }
        try {
          await this.update(record, false)
          record.updateError = null
        } catch (error) {
          if (error instanceof ProgramNeeded) waiting.push({ id: record.id, needed: error })
          else this.notUpdated(record, error)
        }
      }
      if (records.length > git.length) this.save()
    })
    await checkGitUpdates(
      git,
      this.deps,
      (run) => this.queued(run),
      (record) => this.data?.plugins[record.id] === record && shouldCheckPluginUpdate(record, only),
      (record, fetched) => this.update(record, false, fetched),
      (record, error) => this.notUpdated(record, error),
      () => this.save(),
    )
    for (const { id, needed } of waiting) {
      try {
        await this.shelf.fetch(needed)
        await this.withProgram(async () => {
          const record = (await this.load()).plugins[id]
          if (!record) return
          await this.update(record, false)
          record.updateError = null
          this.save()
        })
      } catch (error) {
        await this.queued(async () => {
          const record = (await this.load()).plugins[id]
          if (!record) return
          this.notUpdated(record, error)
          this.save()
        })
      } finally {
        await this.shelf.release(needed)
      }
    }
    return this.list()
  }

  private notUpdated(record: PluginRecord, error: unknown): void {
    record.updateError = (error as Error).message
    this.deps.log('warn', `Could not update the plugin ${record.id}: ${logText(error)}`)
  }

  /** Installs the update that waits (either permission-held or manual-available), once confirmed. */
  async applyUpdate(id: string, revision?: string): Promise<InstalledKettuPlugin> {
    const reviewed =
      revision === undefined
        ? undefined
        : await reviewedGitUpdate(await this.queued(() => this.record(id)), revision, this.deps)
    return this.withProgram(async () => {
      const record = await this.record(id)
      if (record.source.kind === 'git' && !reviewed)
        throw new HostError('conflict', t('plugins.gitChanged'))
      const fetched = reviewed?.(record)
      if (!record.held && !record.availableUpdate)
        throw new HostError('conflict', t('plugins.noUpdate'))
      if (record.held?.local) {
        const { appVersion, log, editSettings } = this.deps
        const had = [record.program, record.previous?.program]
        await applyLocalManifestRefresh(record, {
          appVersion,
          packageDir: this.packageDir(record),
          now: this.now,
          save: () => this.save(),
          touch: (item) => this.touch(item),
          log,
          recalls: this.recalls,
          takeProgram: (contents) => this.takeProgram({ ...record, contents }, had),
          dropPrograms: (left) => this.dropPrograms(record, left),
          snapshot: () => this.snapshot(record),
          apply: (pkg) => this.apply(record, pkg, record.dir),
          editSettings,
        })
      } else {
        await this.update(record, true, fetched)
      }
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
  rollBack(id: string, undoInstall?: string): Promise<InstalledKettuPlugin> {
    return this.queued(async () => {
      const file = await this.load()
      const record = await this.record(id, undoInstall)
      const { previous } = record
      if (!previous) throw new HostError('conflict', t('plugins.noPrevious'))
      const dir = this.packageDir({ id, dir: previous.dir })
      const pkg = readPackage(await readPackageFolder(dir), this.deps.appVersion)
      await this.recalls.refuse({ ...previous, source: record.source, pkg }, record.recallsAccepted)
      const left = foldersOf(record)
      const was = await this.snapshot(record)
      try {
        const restore = settingsForRollback(record, pkg.contents, was)
        await this.apply(record, pkg, previous.dir, restore)
      } catch (error) {
        await this.undo(record, was)
        throw error
      }
      recheckApproval(record, was.contents.permissions)
      record.program = previous.program
      record.declined = record.revision
      record.revision = previous.revision
      deferDynamicAccess(record, was, true)
      record.previous = null
      record.held = null
      record.availableUpdate = null
      this.touch(record)
      await this.recalls.settle(record)
      await this.saveVersion(file, record, left)
      return this.installed(record)
    })
  }

  /** Resolves the installed package's access digests, reading from disk for legacy persisted records. */
  private async baselineAccessDigests(record: PluginRecord): Promise<PluginAccessDigests | null> {
    if (record.accessDigests?.version === ACCESS_DIGESTS_VERSION) return record.accessDigests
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
  private async update(record: PluginRecord, agreed: boolean, checked?: Fetched): Promise<void> {
    if (!checked && !agreed && !(await hasPluginSourceMoved(record, this.deps))) return
    const fetched = checked ?? (await fetchPackage(record.source, this.deps))
    const saveHere = !checked || agreed
    const git = record.source.kind === 'git'
    const sameTree = (revision: string | null) => git && sameGitTree(revision, fetched.revision)
    const changed =
      git && agreed && !sameTree((record.held ?? record.availableUpdate)?.revision ?? null)
    if (changed) agreed = false
    if (
      fetched.revision === record.revision ||
      sameTree(record.revision) ||
      (!agreed && sameTree(record.declined))
    ) {
      if (!record.held?.local) record.held = null
      record.availableUpdate = null
      if (changed) {
        this.save()
        throw new HostError('conflict', t('plugins.gitChanged'))
      }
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
    const waits = hasAddedAccess(added)
    const unapproved = isUnapprovedAccess(added, shown)
    if (waits && (!agreed || unapproved)) {
      record.held = buildHeldUpdate({
        contents: fetched.pkg.contents,
        revision: fetched.revision ?? '',
        added,
        shown,
        now: this.now(),
      })
      record.availableUpdate = null
      if (saveHere) this.save()
      if (changed) throw new HostError('conflict', t('plugins.gitChanged'))
      if (agreed) throw new HostError('conflict', t('plugins.updateChanged'))
      return
    }
    if (!agreed && (git || this.deps.autoUpdateSafeExtensions?.() === false)) {
      const prevAvail = record.availableUpdate ?? null
      record.availableUpdate = {
        version: fetched.pkg.contents.version,
        revision: fetched.revision ?? '',
        ...updateSendsOf(fetched.pkg.contents),
        foundAt: prevAvail?.revision === fetched.revision ? prevAvail.foundAt : this.now(),
      }
      record.held = null
      if (saveHere) this.save()
      if (changed) throw new HostError('conflict', t('plugins.gitChanged'))
      return
    }
    await this.put(record.id, record.source, fetched, record, true, !agreed)
    if (record.source.kind === 'kettu' && fetched.revision) {
      this.deps.count?.(record.source.id, fetched.revision, 'update')
    }
  }

  /** Refuses a package a recall names, but for the recalls the user said yes to, which it gives. */
  private async refuseRecalled(
    source: PluginSource,
    fetched: Fetched,
    before: PluginRecord | undefined,
    acceptRecall?: string,
  ): Promise<string[]> {
    const accepted = [...(before?.recallsAccepted ?? []), ...(acceptRecall ? [acceptRecall] : [])]
    await this.recalls.refuse({ ...fetched, source }, accepted)
    return accepted
  }

  /** Keep the previous package for rollback when requested. Only release Undo on success. */
  private async put(
    id: string,
    source: PluginSource,
    fetched: Fetched,
    before: PluginRecord | undefined,
    keep: boolean,
    automatic = false,
    acceptRecall?: string,
    prior?: RecoveryItems,
  ): Promise<PluginRecord> {
    const accepted = await this.refuseRecalled(source, fetched, before, acceptRecall)
    const left = before ? foldersOf(before) : []
    const was = before ? await this.snapshot(before) : null
    const file = await this.inventory()
    const undoable = this.trash.has(id)
    if (!before && !undoable && file.pendingRemovals?.includes(id)) {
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
    // Before anything changes: a version whose program is not here yet leaves the one before be.
    const had = [before?.program, before?.previous?.program]
    const { contents } = fetched.pkg
    const program = await this.takeProgram({ id, source, contents }, had)
    const dir = `v-${source.kind === 'git' ? 'git-' : ''}${randomBytes(6).toString('hex')}`
    const record = before ?? newRecord(id, source, dir, contents, this.now())
    if (prior) {
      record.kept.skills = prior.skills.map((item) => item.id)
      record.kept.servers = prior.servers.map((item) => item.id)
    }
    try {
      await writePackage(
        this.packageDir({ id, dir }),
        fetched.pkg.files,
        (path) => this.removeDir(path),
        this.deps.log,
      )
    } catch (error) {
      if (program && !had.includes(program)) {
        await this.removePackageDirLocked(id, program.dir, file)
      }
      throw error
    }
    try {
      await this.apply(record, fetched.pkg, dir, undefined, prior && this.deps.recovery)
    } catch (error) {
      await this.undo(record, was, prior)
      if ((before || undoable || prior) && program && !had.includes(program)) {
        await this.removePackageDirLocked(id, program.dir, file)
      }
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
    if (was) recheckApproval(record, was.contents.permissions)
    if (prior) keepRecoveredAccess(record, prior)
    const old = was
      ? {
          dir: was.dir,
          version: was.contents.version,
          revision: record.revision,
          ...(automatic ? { automatic: true } : {}),
          ...(before?.program ? { program: before.program } : {}),
        }
      : null
    const repair = source.kind === 'git' && sameGitTree(record.revision, fetched.revision)
    if (was) deferDynamicAccess(record, was)
    if (!repair) {
      record.declined = null
      record.skippedUpdate = null
      record.previous = keep && old ? old : null
      if (source.kind === 'git' && was) keepRemovedSettings(record, was)
    }
    record.program = program ?? undefined
    record.source = source
    record.revision = fetched.revision
    record.origin = fetched.origin
    record.held = null
    record.availableUpdate = null
    if (before) this.touch(record)
    else record.updatedAt = this.now()
    if (accepted.length > 0) record.recallsAccepted = [...new Set(accepted)]
    file.plugins[id] = record
    if (file.recovering) {
      file.recovering = file.recovering.filter((missing) => missing !== id)
      if (!file.recovering.length) delete file.recovering
    }
    this.dropTrash(id)
    // A version the recall does not name lets go of a plugin the one before kept off.
    await this.recalls.settle(record)
    if (file.pendingRemovals) this.setPendingRemovals(file, file.pendingRemovals)
    await this.saveVersion(file, record, left)
    return record
  }

  private async saveVersion(file: PluginsFile, record: PluginRecord, left: string[]) {
    this.save()
    const kept = foldersOf(record)
    const stale = [...new Set(left)].filter((dir) => !kept.includes(dir))
    if (!stale.length) return
    if (record.source.kind === 'git' && (await this.deps.file.flushWritten?.()) === false) {
      const entries = stale.map((dir) => `${record.id}/${dir}`)
      this.setPendingRemovals(file, [...(file.pendingRemovals ?? []), ...entries])
      this.schedulePendingRemovalRetry()
      throw new HostError('unavailable', t('plugins.versionNotSaved'))
    }
    for (const dir of stale) await this.removePackageDirLocked(record.id, dir, file)
  }

  /** Captures a plugin's package pointer and per-item user settings before a change mutates them. */
  private async snapshot(record: PluginRecord): Promise<PluginSnapshot> {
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
      added: record.added,
      enabled: record.enabled,
      program: record.program,
      recall: record.recall && { ...record.recall },
      recallsAccepted: record.recallsAccepted,
    }
  }

  /**
   * After a failed change: the version before is applied again, or a first install removed, but for
   * the folder when Undo still needs it.
   */
  private async undo(
    record: PluginRecord,
    was: PluginSnapshot | null,
    prior?: RecoveryItems,
  ): Promise<void> {
    try {
      if (was) {
        record.added = was.added
        const files = await readPackageFolder(this.packageDir({ id: record.id, dir: was.dir }))
        await this.apply(record, readPackage(files, this.deps.appVersion), was.dir, was)
        return
      }
      await this.deps.editSettings({
        skills: { remove: record.kept.skills, put: prior?.skills },
        servers: { remove: record.kept.servers, put: prior?.servers },
      })
      if (prior) return
      await this.deps.workflows.remove(record.id)
      if (!this.trash.has(record.id)) await rm(this.folderOf(record.id), RM_DIR)
    } catch (error) {
      this.deps.log('warn', `Could not undo a change to the plugin ${record.id}: ${logText(error)}`)
    } finally {
      // A workflow put back has a new id, and what could not be put back is kept as it is now.
      if (was) this.save()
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
    restore?: ItemSettings,
    recover?: PluginsDeps['recovery'],
  ): Promise<void> {
    const { id } = record
    const root = this.packageDir({ id, dir })
    const data = this.dataDir(id)
    await mkdir(data, { recursive: true })
    const settings = await this.deps.settings()
    const { contents } = pkg
    // A Git recall can stop the plugin before switchItems records which items were on.
    const held = record.source.kind === 'git' && record.recall?.wasEnabled
    const resume: string[] = []
    const own = await this.extensions.again(record, pkg, root)
    const skills: MarketSkill[] = []
    const packaged = contents.skills.map((skill) => {
      const prefix = `${skill.path}/`
      const files = pkg.files
        .filter((file) => file.path.startsWith(prefix))
        .map((file) => ({ ...file, path: file.path.slice(prefix.length) }))
      return { name: skill.name, description: skill.description, files }
    })
    const everySkill = [...packaged, ...own.skills]
    const skipped = taken(id, everySkill, settings.skills)
    const copies = []
    for (const skill of everySkill) {
      if (skipped.some((item) => item.name === skill.name)) continue
      const itemId = pluginItemId(id, skill.name)
      if (recover) copies.push({ id: itemId, name: skill.name, files: skill.files })
      else await this.deps.keepSkill(itemId, skill.name, skill.files)
      const current =
        restore?.skills.get(itemId) ?? settings.skills.find((item) => item.id === itemId)
      const kept = current ?? registrationAccess(record, 'skills', itemId)
      if (kept.on && (current ? held : !restore)) resume.push(itemId)
      skills.push({
        id: itemId,
        name: skill.name,
        description: skill.description,
        source: 'plugin',
        origin: contents.name,
        version: contents.version,
        ...itemAccess(record, kept, current !== undefined),
      })
    }
    const servers: MarketServer[] = []
    const others = settings.servers.filter((item) => !record.kept.servers.includes(item.id))
    for (const portable of [...pkg.servers, ...own.servers]) {
      const itemId = pluginItemId(id, portable.name)
      const current =
        restore?.servers.get(itemId) ?? settings.servers.find((item) => item.id === itemId)
      const kept = current ?? registrationAccess(record, 'servers', itemId)
      if (kept.on && (current ? held : !restore)) resume.push(serverSwitch(record, itemId))
      servers.push({
        id: itemId,
        name: kept.name ?? serverName(portable.name, [...others, ...servers]),
        title: portable.name,
        source: 'plugin',
        version: contents.version,
        spec: serverSpec(portable, root, data),
        ...itemAccess(record, kept, current !== undefined),
      })
    }
    const save = async () => {
      const gone = (before: readonly string[], now: readonly { id: string }[]): string[] =>
        before.filter((itemId) => !now.some((item) => item.id === itemId))
      await this.deps.editSettings({
        skills: { remove: gone(record.kept.skills, skills), put: skills },
        servers: { remove: gone(record.kept.servers, servers), put: servers },
      })
      record.kept.skills = skills.map((item) => item.id)
      record.skipped = skipped
      record.kept.servers = servers.map((item) => item.id)
      if (own.added) record.added = own.added
      else delete record.added
      const items = contents.workflows.flatMap((item) => {
        const file = pkg.files.find((entry) => entry.path === item.path)
        const origin: PluginOrigin = {
          kind: 'plugin',
          pluginId: id,
          name: item.name,
          plugin: contents.title,
        }
        return file ? [{ text: file.data.toString('utf8'), origin }] : []
      })
      if (recover) record.kept.workflows = await recover.workflows.recoverPlugin(id, items)
      else {
        const ids = []
        for (const { text, origin } of items)
          ids.push(await this.deps.workflows.install(text, origin))
        await this.deps.workflows.remove(
          id,
          contents.workflows.map((item) => item.name),
        )
        record.kept.workflows = ids
      }
    }
    if (recover) await recover.skills.recoverPluginSkills(copies, save)
    else await save()
    record.dir = dir
    record.contents = contents
    record.accessDigests = computePackageAccessDigests(pkg)
    record.fingerprint = fingerprintOf(pkg.files)
    record.parsedAppVersion = this.deps.appVersion
    applySwitches(record, resume, restore)
  }

  private installed(record: PluginRecord): InstalledKettuPlugin {
    const { programs } = record.contents
    return {
      id: record.id,
      source: record.source,
      development: record.development,
      enabled: record.enabled,
      installedAt: record.installedAt,
      updatedAt: record.updatedAt,
      revision: record.revision,
      origin: record.origin,
      contents: settingsForClients(record.contents),
      kept: {
        skills: [...record.kept.skills],
        servers: [...record.kept.servers],
        workflows: [...record.kept.workflows],
      },
      added: this.extensions.view(record),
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
      reach: reachOf(record),
      channelKinds: Object.fromEntries(
        Object.entries(record.channelKinds).map(([channel, kinds]) => [channel, [...kinds]]),
      ),
      scriptState:
        record.enabled && record.contents.script
          ? (this.deps.scriptState?.(record.id) ?? 'idle')
          : null,
      status: record.status,
      address: addressOf(record),
      ...(record.contents.requires
        ? { requires: requirementsOf(record, Object.values(this.data?.plugins ?? {})) }
        : {}),
      toolAgents: record.toolAgents === 'all' ? 'all' : [...record.toolAgents],
      controls: { ...controlsOf(record) },
      listenLan: record.listenLan === true,
      ...this.deps.page?.(record.id),
      secretsSet: (this.deps.secretsSet?.(record.id) ?? []).filter((key) =>
        record.contents.settings.some((item) => item.key === key && item.type === 'secret'),
      ),
      ...(record.contents.memoryBackend
        ? { activeMemoryLayers: this.deps.activeMemoryLayers?.(record.id) ?? [] }
        : {}),
      recall: this.recalls.view(record),
      ...(programs
        ? { program: this.shelf.status(programs, record.program, this.deps.program?.(record.id)) }
        : {}),
      ...(record.fingerprint ? { fingerprint: record.fingerprint } : {}),
    }
  }

  private async readRecord(id: string, file = this.load()): Promise<PluginRecord> {
    const record = (await file).plugins[id]
    if (!record) throw notFound(t('plugins.notFound'))
    return record
  }

  private async record(id: string, undoInstall?: string): Promise<PluginRecord> {
    const record = await this.readRecord(id, this.inventory())
    if (undoInstall && installRevision(record) !== undoInstall)
      throw new HostError('conflict', t('plugins.installChanged'))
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
    if (this.data && !this.deps.file.readOnly) this.deps.file.save(this.data)
    this.deps.changed()
  }

  requireWritable(): void {
    if (!this.data || this.deps.file.readOnly)
      throw new HostError('unavailable', t('plugins.inventoryUnavailable'))
  }

  private async inventory(): Promise<PluginsFile> {
    const file = await this.load()
    this.requireWritable()
    return file
  }

  load(): Promise<PluginsFile> {
    if (this.data) return Promise.resolve(this.data)
    this.loading ??= this.deps.file
      .load()
      .catch((error: unknown) => {
        this.deps.log('warn', `Could not read the installed plugins: ${(error as Error).message}`)
        return null
      })
      .then(async (file) => {
        if (!file) {
          this.loadFailed = true
          this.loading = null
          return emptyPluginsFile()
        }
        const records = Object.values(file.plugins)
        await readAllowances(records, (record) => this.packageDir(record))
        const refreshed =
          !this.deps.file.readOnly &&
          (await refreshStaleManifests(records, {
            appVersion: this.deps.appVersion,
            packageDir: (record) => this.packageDir(record),
            now: this.now,
            touch: (record) => this.touch(record),
            log: this.deps.log,
          }))
        const held = this.loadFailed && (await this.recalls.holdBack(records, (r) => this.touch(r)))
        if ((refreshed || held) && !this.deps.file.readOnly) this.deps.file.save(file)
        this.data = file
        if (held) this.deps.workflows.changed()
        if (this.loadFailed) {
          this.loadFailed = false
          this.deps.changed()
        }
        return file
      })
    return this.loading
  }
}
