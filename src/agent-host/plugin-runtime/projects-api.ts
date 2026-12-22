// Plugin API for adding a local folder as a Kettu sidebar project (`projects.add`).
// Enforces the `projects.add` permission, validates path safety identically to `register_project`
// (blocking traversal, roots, OS/system dirs, home root, Kettu data dirs, secret stores, and
// symlink escapes), and ALWAYS requires explicit user confirmation in a host confirmation card
// before registering the project (with TOCTOU re-verification on approval).

import { randomBytes } from 'node:crypto'
import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import os from 'node:os'
import type { HostEvent, Project } from '@shared/agent-host'
import {
  botProjectBasename,
  checkBotExtraFolderSafety,
  isAbsoluteBotFolderPath,
  isHomeRelativeBotFolderPath,
  normalizeBotProjectPath,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import {
  PLUGIN_PROJECT_ADD_CONFIRM_MS,
  PLUGIN_PROJECT_NAME_MAX,
  PLUGIN_PROJECT_PATH_MAX,
  PLUGIN_PROJECT_REASON_MAX,
  type PluginProjectAddAsk,
  type PluginProjectAddInput,
  type PluginProjectAddResult,
} from '@shared/plugins'
import { HostError } from '../errors'
import type { PluginApiCall } from './call'
import type { PluginProjectRefs } from './project-refs'

/** Maximum confirmation cards a single plugin may raise in one rolling rate-limit window. */
export const PLUGIN_PROJECT_ADD_RATE_LIMIT = 10
/** Rolling rate-limit window for `projects.add` confirmation prompts (10 minutes). */
export const PLUGIN_PROJECT_ADD_RATE_WINDOW_MS = 10 * 60_000

export interface PluginProjectAddPluginInfo {
  name: string
  title: string
  icon: string | null
}

export interface PluginProjectAddServiceDeps {
  platform: Platform | (() => Platform)
  userDataPath?: string | (() => string)
  homeDir?: () => string
  hostName: () => string
  projects: () => readonly Project[]
  addProject: (canonicalPath: string, options?: { name?: string }) => Promise<Project>
  pluginInfo: (pluginId: string) => PluginProjectAddPluginInfo | null
  interactivePorts: () => readonly string[]
  isInteractivePort?: (portId: string) => boolean
  broadcast: (event: HostEvent) => void
  stat?: (target: string) => Promise<{ isDirectory(): boolean }>
  realpath?: (target: string) => Promise<string>
  now?: () => number
  confirmMs?: number
  rateLimit?: number
  rateWindowMs?: number
  log?: (level: 'info' | 'warn', message: string) => void
}

export interface PluginProjectsDeps {
  add(pluginId: string, rawInput: unknown): Promise<PluginProjectAddResult>
}

interface Waiter {
  resolve(result: PluginProjectAddResult): void
  reject(error: Error): void
}

interface PendingAsk {
  ask: PluginProjectAddAsk
  waiters: Set<Waiter>
  timer: ReturnType<typeof setTimeout>
  answering: boolean
}

const ALLOWED_KEYS: readonly string[] = ['path', 'name', 'reason']

/** Strictly parses and bounds the options passed to `kettu.call('projects.add', options)`. */
export function parseProjectAddInput(rawInput: unknown): PluginProjectAddInput {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    throw new Error('The options must be an object')
  }
  const record = rawInput as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.includes(key)) {
      throw new Error(`The options has no option "${key.slice(0, 100)}"`)
    }
  }
  if (typeof record.path !== 'string') {
    throw new Error('path must be a non-empty local folder path')
  }
  const rawPath = record.path.trim()
  if (!rawPath || rawPath.length > PLUGIN_PROJECT_PATH_MAX || /[\0\r\n]/.test(rawPath)) {
    throw new Error(
      `path must be a valid folder path of at most ${PLUGIN_PROJECT_PATH_MAX} characters`,
    )
  }

  let name: string | undefined
  if (record.name !== undefined) {
    if (typeof record.name !== 'string' || /[\0\r\n]/.test(record.name)) {
      throw new Error('name must be a single-line string')
    }
    const trimmed = record.name.trim()
    if (!trimmed || trimmed.length > PLUGIN_PROJECT_NAME_MAX) {
      throw new Error(
        `name must be non-blank text of at most ${PLUGIN_PROJECT_NAME_MAX} characters`,
      )
    }
    name = trimmed
  }

  let reason: string | undefined
  if (record.reason !== undefined) {
    if (typeof record.reason !== 'string' || record.reason.includes('\0')) {
      throw new Error('reason must be a string')
    }
    const trimmed = record.reason.trim()
    if (trimmed.length > PLUGIN_PROJECT_REASON_MAX) {
      throw new Error(`reason must be at most ${PLUGIN_PROJECT_REASON_MAX} characters`)
    }
    if (trimmed.length > 0) reason = trimmed
  }

  return {
    path: rawPath,
    ...(name === undefined ? {} : { name }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * Coordinates user-confirmed sidebar project additions requested by plugins via `projects.add`.
 * Never auto-approves; enforces path safety before showing the card and re-validates on approval.
 */
export class PluginProjectAddService implements PluginProjectsDeps {
  private readonly pending = new Map<string, PendingAsk>()
  private readonly preparing = new Map<string, Promise<void>>()
  private readonly promptHistory = new Map<string, number[]>()
  private readonly statFn: (target: string) => Promise<{ isDirectory(): boolean }>
  private readonly realpathFn: (target: string) => Promise<string>
  private readonly homeDirFn: () => string
  private readonly nowFn: () => number
  private readonly confirmMs: number
  private readonly rateLimit: number
  private readonly rateWindowMs: number

  constructor(private readonly deps: PluginProjectAddServiceDeps) {
    this.statFn = deps.stat ?? ((target) => fsStat(target))
    this.realpathFn = deps.realpath ?? ((target) => fsRealpath(target))
    this.homeDirFn = deps.homeDir ?? (() => os.homedir())
    this.nowFn = deps.now ?? Date.now
    this.confirmMs = deps.confirmMs ?? PLUGIN_PROJECT_ADD_CONFIRM_MS
    this.rateLimit = deps.rateLimit ?? PLUGIN_PROJECT_ADD_RATE_LIMIT
    this.rateWindowMs = deps.rateWindowMs ?? PLUGIN_PROJECT_ADD_RATE_WINDOW_MS
  }

  private platform(): Platform {
    return typeof this.deps.platform === 'function' ? this.deps.platform() : this.deps.platform
  }

  private userDataPath(): string | undefined {
    return typeof this.deps.userDataPath === 'function'
      ? this.deps.userDataPath()
      : this.deps.userDataPath
  }

  private async validateFolder(rawPath: string): Promise<{ path: string; folderName: string }> {
    const trimmed = rawPath.trim()
    if (!trimmed || /[\0\r\n]/.test(trimmed)) {
      throw new Error('A valid absolute local folder path is required')
    }
    if (trimmed.split(/[/\\]+/).some((segment) => segment === '..')) {
      throw new Error('Path traversal segments ("..") are not allowed when adding a project')
    }
    const platform = this.platform()
    const isAbs = isAbsoluteBotFolderPath(trimmed, platform)
    const isHomeRel = isHomeRelativeBotFolderPath(trimmed, platform)
    if (!isAbs && !isHomeRel) {
      throw new Error('An absolute local folder path (or ~/... path) is required to add a project')
    }

    const homeDir = this.homeDirFn()
    let candidate = trimmed
    if (isHomeRel) {
      const homeCheck = checkBotExtraFolderSafety(trimmed, platform, { allowHomePrefix: true })
      if (!homeCheck.ok) throw new Error(homeCheck.reason)
      candidate = `${homeDir}${trimmed.slice(1)}`
    }

    const userDataPath = this.userDataPath()
    const lexical = checkBotExtraFolderSafety(candidate, platform, {
      homeDir,
      userDataPath,
    })
    if (!lexical.ok) throw new Error(lexical.reason)

    let info: { isDirectory(): boolean }
    try {
      info = await this.statFn(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`Folder "${candidate}" does not exist`, { cause: error })
      }
      throw new Error(error instanceof Error ? error.message : String(error), { cause: error })
    }
    if (!info.isDirectory()) {
      throw new Error(`Path "${candidate}" is not a folder`)
    }

    let canonical: string
    try {
      canonical = await this.realpathFn(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`Folder "${candidate}" does not exist`, { cause: error })
      }
      throw new Error(error instanceof Error ? error.message : String(error), { cause: error })
    }

    const realSafety = checkBotExtraFolderSafety(canonical, platform, {
      homeDir,
      userDataPath,
    })
    if (!realSafety.ok) throw new Error(realSafety.reason)

    return {
      path: canonical,
      folderName: botProjectBasename(canonical, platform),
    }
  }

  private async findActiveProject(canonical: string): Promise<Project | null> {
    const platform = this.platform()
    const wantKey = normalizeBotProjectPath(canonical, platform)
    const active = this.deps.projects().filter((proj) => proj.archivedAt === null)
    for (const proj of active) {
      if (normalizeBotProjectPath(proj.path, platform) === wantKey) {
        return proj
      }
      const canonicalProj = await this.realpathFn(proj.path).catch(() => null)
      if (canonicalProj && normalizeBotProjectPath(canonicalProj, platform) === wantKey) {
        return proj
      }
    }
    for (const proj of active) {
      const folders = proj.folders ?? []
      for (const folder of folders) {
        if (normalizeBotProjectPath(folder, platform) === wantKey) {
          return proj
        }
        const canonicalFolder = await this.realpathFn(folder).catch(() => null)
        if (canonicalFolder && normalizeBotProjectPath(canonicalFolder, platform) === wantKey) {
          return proj
        }
      }
    }
    return null
  }

  /** Requests explicit user confirmation in a card to register a local folder as a project. */
  async add(pluginId: string, rawInput: unknown): Promise<PluginProjectAddResult> {
    const parsed = parseProjectAddInput(rawInput)
    const outcome = await this.withPrepareLock(pluginId, async () => {
      const folder = await this.validateFolder(parsed.path)

      const existing = await this.findActiveProject(folder.path)
      if (existing) {
        return {
          kind: 'immediate' as const,
          result: {
            outcome: 'already_registered',
            added: false,
            project: { path: existing.path, name: existing.name },
          } satisfies PluginProjectAddResult,
        }
      }

      const platform = this.platform()
      const wantKey = normalizeBotProjectPath(folder.path, platform)
      const resolvedName = parsed.name ?? folder.folderName
      const customName = parsed.name !== undefined && parsed.name !== folder.folderName

      // Enforce at most one active confirmation card per plugin; coalesce identical concurrent calls.
      for (const entry of this.pending.values()) {
        if (entry.ask.pluginId !== pluginId) continue
        if (
          normalizeBotProjectPath(entry.ask.path, platform) === wantKey &&
          entry.ask.name === resolvedName
        ) {
          const promise = new Promise<PluginProjectAddResult>((resolve, reject) => {
            entry.waiters.add({ resolve, reject })
          })
          return { kind: 'wait' as const, promise }
        }
        throw new Error('This plugin already has a pending request to add a project')
      }

      if (this.deps.interactivePorts().length === 0) {
        throw new Error('No Kettu client is connected to confirm adding this project')
      }

      const plugin = this.deps.pluginInfo(pluginId)
      if (!plugin) {
        throw new Error('The requesting plugin is not installed or enabled')
      }

      const now = this.nowFn()
      const cutoff = now - this.rateWindowMs
      const recent = (this.promptHistory.get(pluginId) ?? []).filter((at) => at > cutoff)
      if (recent.length >= this.rateLimit) {
        if (recent.length > 0) this.promptHistory.set(pluginId, recent)
        else this.promptHistory.delete(pluginId)
        throw new Error(
          `This plugin has asked to add ${this.rateLimit} projects recently, the rate limit. Try again later.`,
        )
      }
      recent.push(now)
      this.promptHistory.set(pluginId, recent)

      const requestId = randomBytes(16).toString('base64url')
      const hostName = this.deps.hostName().trim() || os.hostname()
      const ask: PluginProjectAddAsk = {
        requestId,
        pluginId,
        pluginName: plugin.name,
        pluginTitle: plugin.title,
        pluginIcon: plugin.icon,
        path: folder.path,
        folderName: folder.folderName,
        name: resolvedName,
        ...(customName ? { customName: true } : {}),
        ...(parsed.reason ? { reason: parsed.reason } : {}),
        hostName,
        expiresAt: now + this.confirmMs,
      }

      const entry: PendingAsk = {
        ask,
        waiters: new Set(),
        timer: setTimeout(() => this.expire(requestId), this.confirmMs),
        answering: false,
      }
      entry.timer.unref?.()
      this.pending.set(requestId, entry)

      const promise = new Promise<PluginProjectAddResult>((resolve, reject) => {
        entry.waiters.add({ resolve, reject })
      })
      this.deps.broadcast({ type: 'plugins.projectAddAsked', ask })
      return { kind: 'wait' as const, promise }
    })

    return outcome.kind === 'immediate' ? outcome.result : outcome.promise
  }

  private async withPrepareLock<T>(pluginId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.preparing.get(pluginId)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous ? previous.then(() => gate) : gate
    this.preparing.set(pluginId, tail)
    if (previous) await previous
    try {
      return await run()
    } finally {
      release()
      if (this.preparing.get(pluginId) === tail) this.preparing.delete(pluginId)
    }
  }

  /** Returns all currently pending confirmation cards so newly connected clients can display them. */
  pendingAsks(): PluginProjectAddAsk[] {
    return [...this.pending.values()]
      .filter((entry) => !entry.answering)
      .map((entry) => ({ ...entry.ask }))
  }

  /** Applies the user's answer to a pending confirmation card; the first answer wins everywhere. */
  async answer(requestId: string, allow: boolean, portId: string): Promise<void> {
    if (this.deps.isInteractivePort && !this.deps.isInteractivePort(portId)) {
      throw new HostError('forbidden', 'Only a connected Kettu client may confirm adding a project')
    }
    const entry = this.pending.get(requestId)
    if (!entry || entry.answering) {
      throw new HostError('not_found', 'This project confirmation request is no longer active')
    }
    entry.answering = true
    clearTimeout(entry.timer)

    if (!allow) {
      this.pending.delete(requestId)
      this.deps.broadcast({ type: 'plugins.projectAddSettled', requestId })
      this.resolveWaiters(entry, { outcome: 'declined', added: false, project: null })
      return
    }

    if (!this.deps.pluginInfo(entry.ask.pluginId)) {
      const error = new Error('The requesting plugin stopped before the project was added')
      this.pending.delete(requestId)
      this.deps.broadcast({ type: 'plugins.projectAddSettled', requestId })
      this.rejectWaiters(entry, error)
      throw new HostError('not_found', error.message)
    }

    // TOCTOU re-validation: re-verify existence, directory type, realpath, and safety after approval.
    const platform = this.platform()
    let rechecked: { path: string; folderName: string }
    try {
      rechecked = await this.validateFolder(entry.ask.path)
      if (
        normalizeBotProjectPath(rechecked.path, platform) !==
        normalizeBotProjectPath(entry.ask.path, platform)
      ) {
        throw new Error('The folder target changed before confirmation completed')
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      this.pending.delete(requestId)
      this.deps.broadcast({ type: 'plugins.projectAddSettled', requestId })
      this.rejectWaiters(entry, err)
      throw new HostError('invalid_params', err.message)
    }

    const existing = await this.findActiveProject(rechecked.path)
    if (existing) {
      this.pending.delete(requestId)
      this.deps.broadcast({ type: 'plugins.projectAddSettled', requestId })
      this.resolveWaiters(entry, {
        outcome: 'already_registered',
        added: false,
        project: { path: existing.path, name: existing.name },
      })
      return
    }

    try {
      const added = await this.deps.addProject(
        rechecked.path,
        entry.ask.customName ? { name: entry.ask.name } : undefined,
      )
      this.pending.delete(requestId)
      this.deps.broadcast({ type: 'plugins.projectAddSettled', requestId })
      this.resolveWaiters(entry, {
        outcome: 'added',
        added: true,
        project: { path: added.path, name: added.name },
      })
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      this.pending.delete(requestId)
      this.deps.broadcast({ type: 'plugins.projectAddSettled', requestId })
      this.rejectWaiters(entry, err)
      throw error
    }
  }

  /** Cancels any pending confirmation cards raised by a plugin that stopped, crashed, or unloaded. */
  pluginStopped(pluginId: string): void {
    for (const [requestId, entry] of [...this.pending]) {
      if (entry.ask.pluginId !== pluginId || entry.answering) continue
      this.pending.delete(requestId)
      clearTimeout(entry.timer)
      this.deps.broadcast({ type: 'plugins.projectAddSettled', requestId })
      this.rejectWaiters(
        entry,
        new Error('The plugin stopped before the project request was answered'),
      )
    }
  }

  /** Cancels pending asks if no interactive Kettu client remains connected to answer them. */
  portClosed(): void {
    if (this.pending.size === 0 || this.deps.interactivePorts().length > 0) return
    for (const [requestId, entry] of [...this.pending]) {
      if (entry.answering) continue
      this.pending.delete(requestId)
      clearTimeout(entry.timer)
      this.rejectWaiters(
        entry,
        new Error('No Kettu client remained connected to confirm adding this project'),
      )
    }
  }

  /** Clears timers and rejects all pending asks during host shutdown. */
  dispose(): void {
    for (const [requestId, entry] of [...this.pending]) {
      this.pending.delete(requestId)
      clearTimeout(entry.timer)
      this.rejectWaiters(
        entry,
        new Error('The host stopped before the project request was answered'),
      )
    }
  }

  private expire(requestId: string): void {
    const entry = this.pending.get(requestId)
    if (!entry || entry.answering) return
    this.pending.delete(requestId)
    this.deps.log?.(
      'info',
      `Project add request ${requestId} from ${entry.ask.pluginId} expired without answer`,
    )
    this.deps.broadcast({ type: 'plugins.projectAddSettled', requestId })
    this.resolveWaiters(entry, { outcome: 'expired', added: false, project: null })
  }

  private resolveWaiters(entry: PendingAsk, result: PluginProjectAddResult): void {
    const waiters = [...entry.waiters]
    entry.waiters.clear()
    for (const waiter of waiters) waiter.resolve(result)
  }

  private rejectWaiters(entry: PendingAsk, error: Error): void {
    const waiters = [...entry.waiters]
    entry.waiters.clear()
    for (const waiter of waiters) waiter.reject(error)
  }
}

/** Registers the `projects.add` plugin API call gated by the `projects.add` permission. */
export function projectCalls(
  deps?: PluginProjectsDeps,
  refs?: Pick<PluginProjectRefs, 'one'>,
): Record<string, PluginApiCall> {
  return {
    'projects.add': {
      permission: 'projects.add',
      run: async ({ pluginId }, [input]) => {
        if (!deps) throw new Error('projects.add is unavailable in this host')
        const result = await deps.add(pluginId, input)
        if (!result.project || !refs) return result
        return {
          ...result,
          project: { ...result.project, ...(await refs.one(result.project.path)) },
        }
      },
    },
  }
}
