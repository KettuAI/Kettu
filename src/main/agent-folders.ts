// The agents a user adds beside a harness's default one, each with a configuration folder of its
// own: one Kettu makes under the user's home folder, or one picked in the folder dialog or typed
// on a device. A folder belongs to one agent, and an agent keeps its folder; only main, or the
// daemon, writes the paths into the settings.

import { randomBytes } from 'node:crypto'
import {
  chmod,
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import os from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { detachSharedAgyConfig, ensureSharedAgyConfig } from '@shared/antigravity-config-link'
import type { AddedAgent } from '@shared/settings'
import {
  addedAgentId,
  harnessOf,
  isAgentId,
  isHarnessId,
  MULTI_AGENT_HARNESSES,
  type AgentId,
  type HarnessId,
} from '@shared/thread'
import { t } from './i18n'
import type { SettingsStore } from './settings'
import { agentName, SettingsError } from './settings-schema'

/** The folder every harness that carries agents uses when nothing moves it, from the home folder. */
const DEFAULT_FOLDERS: Partial<Record<HarnessId, { folder: string; name: string }>> = {
  'claude-code': { folder: '.claude', name: 'Claude Code' },
  codex: { folder: '.codex', name: 'Codex' },
  codebuddy: { folder: '.codebuddy', name: 'Codebuddy Code' },
  grok: { folder: '.grok', name: 'Grok' },
}

/** Brief backoff delays on Windows while exiting child processes release directory handles. */
const WINDOWS_TRASH_RETRY_DELAYS_MS: readonly number[] = [150, 300, 600, 1_200]

export interface AgentFoldersOptions {
  /** Stops active agent processes and cancels in-flight refreshes before trashing an agent folder. */
  beforeRemove?: (agentId: AgentId) => Promise<void>
  /** Releases any removal hold when trashing fails so the still-registered agent remains usable. */
  onRemoveFailed?: (agentId: AgentId) => Promise<void>
  /** Overrides permanent recursive deletion (`fs.rm`) for testing fallback behavior. */
  permanentDelete?: (folder: string) => Promise<void>
  /** Platform override for testing Windows retry behavior. */
  platform?: NodeJS.Platform
  /** Retry delays in milliseconds for Windows handle-release retries. */
  trashRetryDelaysMs?: readonly number[]
}

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function describeDeleteError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const parts: string[] = [error.message || error.name]
  const details: string[] = []
  const err = error as NodeJS.ErrnoException & { cause?: unknown }
  if (typeof err.code === 'string' && err.code) details.push(`code=${err.code}`)
  if (typeof err.errno === 'number') details.push(`errno=${err.errno}`)
  if (typeof err.syscall === 'string' && err.syscall) details.push(`syscall=${err.syscall}`)
  if (details.length > 0) parts.push(`[${details.join(', ')}]`)
  if (err.cause !== undefined) {
    const causeText = err.cause instanceof Error ? err.cause.message : String(err.cause)
    if (causeText && !parts[0]!.includes(causeText)) parts.push(`cause: ${causeText}`)
  }
  return parts.join(' ')
}

async function resolved(folder: string): Promise<string> {
  const real = await realpath(folder).catch(() => folder)
  return process.platform === 'win32' ? real.toLowerCase() : real
}

async function exists(folder: string): Promise<boolean> {
  return (await stat(folder).catch(() => null))?.isDirectory() ?? false
}

async function isMissing(folder: string): Promise<boolean> {
  try {
    await lstat(folder)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export class AgentFolders {
  /**
   * The folders the dialog returned this run, or a device typed and the host found, the only
   * existing ones an agent may be given.
   */
  private readonly picked = new Set<string>()
  private readonly removing = new Set<AgentId>()

  constructor(
    private readonly settings: SettingsStore,
    /** `<home>/.kettu/agents`, where Kettu makes the folders of the agents it creates. */
    private readonly root: string,
    /** Moves a folder Kettu made out of the way: to the trash, or where the daemon keeps them. */
    private readonly trash: (folder: string) => Promise<void>,
    private readonly log: (message: string) => void = (message) => console.warn(message),
    private readonly homeDir: string = os.homedir(),
    private readonly options: AgentFoldersOptions = {},
  ) {}

  /**
   * Moves the folders Kettu made while they lived beside its own data, once: they belong to the
   * user and must outlive the app. A folder on another volume is copied.
   */
  async moveCreatedAgents(legacyRoot: string): Promise<void> {
    const agents = this.settings
      .get()
      .addedAgents.filter((agent) => agent.created && this.inside(legacyRoot, agent.configDir))
    if (agents.length === 0) return
    await mkdir(this.root, { recursive: true })
    for (const agent of agents) {
      const target = join(this.root, agent.id)
      try {
        if (!(await exists(target))) await this.moveFolder(agent.configDir, target)
        this.settings.moveAgent(agent.id, target)
      } catch (error) {
        this.log(`Could not move ${agent.configDir} to ${target}: ${(error as Error).message}`)
      }
    }
  }

  private async moveFolder(from: string, to: string): Promise<void> {
    try {
      await rename(from, to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await cp(from, to, { recursive: true })
      await rm(from, { recursive: true, force: true })
    }
  }

  private inside(root: string, folder: string): boolean {
    const path = relative(root, folder)
    return path !== '' && !path.startsWith('..') && !isAbsolute(path)
  }

  /** Records a folder the user picked in the dialog or the host checked, which `add` may take. */
  remember(folder: string): void {
    this.picked.add(folder)
  }

  /**
   * Adds an agent to a harness that carries agents, with a new folder when `folder` is null.
   * Resolves to the new agent's id.
   */
  async add(harness: unknown, name: unknown, folder: unknown, options?: unknown): Promise<AgentId> {
    if (!isHarnessId(harness) || !MULTI_AGENT_HARNESSES.includes(harness)) {
      throw new SettingsError(`Agents cannot be added to "${String(harness)}"`)
    }
    let sharedConfig = false
    let readOnlyExisting = false
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        throw new SettingsError('Add agent options must be an object')
      }
      const raw = (options as Record<string, unknown>).sharedConfig
      if (raw !== undefined && typeof raw !== 'boolean') {
        throw new SettingsError('"sharedConfig" must be a boolean')
      }
      if (harness === 'antigravity' && raw === true) sharedConfig = true
      const ro = (options as Record<string, unknown>).readOnlyExisting
      if (ro === true) readOnlyExisting = true
    }
    const shown = agentName(name)
    const current = this.settings.get()
    const id = addedAgentId(
      harness,
      shown,
      current.addedAgents.map((agent) => agent.id),
    )
    let configDir: string
    let created: boolean
    if (folder === null) {
      configDir = join(this.root, id)
      await mkdir(configDir, { recursive: true, mode: 0o700 })
      created = true
    } else {
      if (typeof folder !== 'string' || !this.picked.has(folder)) {
        throw new SettingsError('Choose the folder in the dialog')
      }
      await this.assertFree(harness, folder)
      configDir = folder
      created = false
    }
    if (harness === 'antigravity' && !(readOnlyExisting && !created)) {
      await mkdir(join(configDir, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 })
      if (sharedConfig) {
        await ensureSharedAgyConfig(configDir, { homeDir: this.homeDir })
      }
    }
    if (harness === 'zcode' && !(readOnlyExisting && !created)) {
      // 为 Kettu 新增的 ZCode 多账号隔离目录预初始化受管 0600 私有密钥文件，避免与桌面端 OS Keychain 冲突。
      const v2Dir = join(configDir, '.zcode', 'v2')
      const sourceFile = join(v2Dir, 'credential-source')
      const credFile = join(v2Dir, 'credentials.json')
      const secretFile = join(v2Dir, 'credential-secret')
      await mkdir(v2Dir, { recursive: true, mode: 0o700 })
      const hasSource = (await stat(sourceFile).catch(() => null))?.isFile() ?? false
      const rawCreds = await readFile(credFile, 'utf8').catch(() => '')
      if (!hasSource && !rawCreds.includes('enc:v2:os:')) {
        try {
          const handle = await open(secretFile, 'wx', 0o600)
          try {
            await handle.writeFile(randomBytes(32).toString('base64url'), 'utf8')
          } finally {
            await handle.close()
          }
          if (process.platform !== 'win32') await chmod(secretFile, 0o600).catch(() => {})
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
    }
    const agent: AddedAgent = {
      id,
      name: shown,
      configDir,
      created,
      ...(sharedConfig ? { sharedConfig: true } : {}),
    }
    this.settings.addAgent(agent)
    return id
  }

  /** Switches an added Antigravity agent between isolated and shared `~/.gemini/config`. */
  async setSharedConfig(agentId: unknown, sharedConfig: unknown): Promise<void> {
    if (!isAgentId(agentId)) throw new SettingsError(`Unknown agent "${String(agentId)}"`)
    if (typeof sharedConfig !== 'boolean') {
      throw new SettingsError('"sharedConfig" must be a boolean')
    }
    const agent = this.settings.get().addedAgents.find((candidate) => candidate.id === agentId)
    if (!agent) throw new SettingsError(`No added agent "${agentId}"`)
    if (harnessOf(agent.id) !== 'antigravity') {
      throw new SettingsError(`Agent "${agentId}" does not support shared config`)
    }
    if (sharedConfig) {
      await ensureSharedAgyConfig(agent.configDir, { homeDir: this.homeDir })
    } else {
      await detachSharedAgyConfig(agent.configDir, { recreateEmptyDir: true })
    }
    this.settings.setAgentSharedConfig(agentId, sharedConfig)
  }

  rename(agentId: unknown, name: unknown): void {
    if (!isAgentId(agentId)) throw new SettingsError(`Unknown agent "${String(agentId)}"`)
    this.settings.renameAgent(agentId, agentName(name))
  }

  private async deleteFolder(agentId: AgentId, folder: string, permanent: boolean): Promise<void> {
    const platform = this.options.platform ?? process.platform
    const retryDelays =
      platform === 'win32' ? (this.options.trashRetryDelaysMs ?? WINDOWS_TRASH_RETRY_DELAYS_MS) : []
    const removeFn = permanent
      ? (this.options.permanentDelete ?? ((target) => rm(target, { recursive: true, force: true })))
      : this.trash
    const actionLabel = permanent ? 'permanent folder removal' : 'folder removal'
    let lastError: unknown
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        await removeFn(folder)
        return
      } catch (error) {
        lastError = error
        if (await isMissing(folder)) return
        if (attempt >= retryDelays.length) break
        const delay = retryDelays[attempt]!
        this.log(
          `Retrying ${actionLabel} for ${agentId} (${folder}) in ${delay} ms after attempt ${attempt + 1} failed: ${describeDeleteError(error)}`,
        )
        await waitMs(delay)
        if (await isMissing(folder)) return
      }
    }
    const detail = describeDeleteError(lastError)
    const verb = permanent ? 'permanently delete' : 'delete'
    this.log(`Could not ${verb} managed folder for ${agentId} (${folder}): ${detail}`)
    throw new Error(`Could not ${verb} folder ${folder}: ${detail}`, { cause: lastError })
  }

  /**
   * Removes an added agent. Its folder is removed (moved to Trash by default, or permanently
   * deleted with `fs.rm` when `options.permanent` is true) only when Kettu made it and the user
   * chose so; a folder the user picked stays as it is.
   *
   * Stops active processes and cancels in-flight refreshes before removing the folder, and runs
   * folder removal before unregistering from settings so a failed deletion leaves the agent
   * registered and retryable instead of stranding its managed folder on disk.
   */
  async remove(agentId: unknown, trash: unknown, options?: unknown): Promise<void> {
    if (!isAgentId(agentId)) throw new SettingsError(`Unknown agent "${String(agentId)}"`)
    if (this.removing.has(agentId)) throw new SettingsError(`${agentId} is already being removed`)
    this.removing.add(agentId)
    return this.removeAgent(agentId, trash, options).finally(() => this.removing.delete(agentId))
  }

  private async removeAgent(agentId: AgentId, trash: unknown, options?: unknown): Promise<void> {
    if (typeof trash !== 'boolean') throw new SettingsError('"trash" must be a boolean')
    let permanent = false
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        throw new SettingsError('Remove agent options must be an object')
      }
      const rawPermanent = (options as Record<string, unknown>).permanent
      if (rawPermanent !== undefined && typeof rawPermanent !== 'boolean') {
        throw new SettingsError('"permanent" must be a boolean')
      }
      permanent = rawPermanent === true
    }
    const agent = this.settings.get().addedAgents.find((candidate) => candidate.id === agentId)
    if (!agent && !isHarnessId(agentId)) throw new SettingsError(`No added agent "${agentId}"`)
    if (trash && agent?.created && this.inRoot(agent.configDir)) {
      let prepared = false
      if (this.options.beforeRemove) {
        try {
          await this.options.beforeRemove(agent.id)
          prepared = true
        } catch (error) {
          this.log(
            `Could not stop active processes or refreshes for ${agent.id} before deleting ${agent.configDir}: ${describeDeleteError(error)}`,
          )
        }
      }
      const releaseHold = async (): Promise<void> => {
        if (!prepared || !this.options.onRemoveFailed) return
        await this.options.onRemoveFailed(agent.id).catch((releaseError) => {
          this.log(
            `Could not release removal hold for ${agent.id}: ${describeDeleteError(releaseError)}`,
          )
        })
      }
      if (!(await isMissing(agent.configDir))) {
        let detachedSharedAgyConfig = false
        if (harnessOf(agent.id) === 'antigravity') {
          // Always unlink a shared `~/.gemini/config` symlink/junction before deleting the folder.
          try {
            detachedSharedAgyConfig = await detachSharedAgyConfig(agent.configDir)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              await releaseHold()
              throw error
            }
          }
        }
        try {
          await this.deleteFolder(agent.id, agent.configDir, permanent)
        } catch (error) {
          if (detachedSharedAgyConfig && agent.sharedConfig) {
            await ensureSharedAgyConfig(agent.configDir, { homeDir: this.homeDir }).catch(
              (restoreError) => {
                this.log(
                  `Could not restore shared Antigravity config link for ${agent.id}: ${(restoreError as Error).message}`,
                )
              },
            )
          }
          await releaseHold()
          throw error
        }
      }
      if (!this.settings.get().addedAgents.some((candidate) => candidate.id === agentId)) return
    }
    this.settings.removeAgent(agentId)
  }

  private inRoot(folder: string): boolean {
    return this.inside(this.root, folder)
  }

  /** Refuses a folder another agent already has: an added one, or a harness's default folder. */
  private async assertFree(harness: HarnessId, folder: string): Promise<void> {
    const wanted = await resolved(folder)
    const current = this.settings.get()
    for (const other of current.addedAgents) {
      if ((await resolved(other.configDir)) === wanted) {
        throw new SettingsError(t('agents.folderTaken', { agent: other.name }))
      }
    }
    for (const [id, { folder: home, name }] of Object.entries(DEFAULT_FOLDERS) as [
      HarnessId,
      { folder: string; name: string },
    ][]) {
      const moved = current.agents[id]?.configDir
      const own = moved ?? join(this.homeDir, home)
      if ((await resolved(own)) === wanted) {
        throw new SettingsError(t('agents.folderTaken', { agent: name }))
      }
    }
    if (harness === 'claude-code' && wanted === (await resolved(this.root))) {
      throw new SettingsError(t('agents.folderTaken', { agent: 'Kettu' }))
    }
    // An Antigravity agent's files go in `.gemini` of its folder, the default agent's in the home's.
    if (harness === 'antigravity' && wanted === (await resolved(this.homeDir))) {
      throw new SettingsError(t('agents.folderTaken', { agent: 'Google Antigravity' }))
    }
  }
}
