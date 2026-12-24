// Registers the app to start at login and decides how such a start opens its window.

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, posix } from 'node:path'
import { app } from 'electron'
import { closeBehavior } from '@shared/close-behavior'
import type { LoginItemStatus } from '@shared/ipc'
import type { SettingsFile } from '@shared/settings'
import type { SettingsStore } from './settings'
import { t } from './i18n'
import { createLogger } from './log'

const log = createLogger('login-item')

export const OPENED_AT_LOGIN_FLAG = '--opened-at-login'

export type StartMode = 'window' | 'minimized' | 'hidden'

/**
 * macOS opens without a window, and so do Windows and Linux when closing the window hides it;
 * otherwise they start with the window minimized.
 */
export function startMode(
  platform: NodeJS.Platform,
  openedAtLogin: boolean,
  hides: boolean,
): StartMode {
  if (!openedAtLogin) return 'window'
  return platform === 'darwin' || hides ? 'hidden' : 'minimized'
}

/** macOS reports a login start itself; the other platforms pass the flag in the login item. */
export function isOpenedAtLogin(
  platform: NodeJS.Platform,
  argv: readonly string[],
  wasOpenedAtLogin: boolean,
): boolean {
  return platform === 'darwin' ? wasOpenedAtLogin : argv.includes(OPENED_AT_LOGIN_FLAG)
}

/** How this start opens its window, by what closing it would do now. */
export function loginStart(settings: SettingsFile, wasOpenedAtLogin: boolean): StartMode {
  const { platform, argv } = process
  const hides = closeBehavior(settings) === 'hide'
  return startMode(platform, isOpenedAtLogin(platform, argv, wasOpenedAtLogin), hides)
}

/** The autostart file's path, always in Linux's own form, whichever platform writes it. */
export function autostartPath(home: string): string {
  return posix.join(home.replaceAll('\\', '/'), '.config', 'autostart', 'kettu.desktop')
}

/** The AppImage's own path when running from one: the desktop entry must start that file. */
export function linuxExecPath(execPath: string, appImage: string | undefined): string {
  return appImage && appImage.length > 0 ? appImage : execPath
}

function execArgument(value: string): string {
  const escaped = value.replace(/[\\"`$]/g, (character) => `\\${character}`).replace(/%/g, '%%')
  return `"${escaped}"`
}

/** The desktop entry's text, with the app as its Exec and the flag that marks a login start. */
export function autostartEntry(execPath: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Kettu',
    `Exec=${execArgument(execPath)} ${OPENED_AT_LOGIN_FLAG}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n')
}

/**
 * Whether a Linux `.desktop` autostart entry is active according to the XDG Autostart spec.
 * Empty files or entries setting `Hidden=true` or `X-GNOME-Autostart-enabled=false` inside
 * `[Desktop Entry]` are inactive.
 */
export function isLinuxDesktopEntryEnabled(content: string): boolean {
  if (content.trim().length === 0) return false
  let inDesktopEntry = false
  let sawSection = false
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      sawSection = true
      inDesktopEntry = line === '[Desktop Entry]'
      continue
    }
    if (sawSection && !inDesktopEntry) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    const value = line
      .slice(eq + 1)
      .trim()
      .toLowerCase()
    if (key === 'Hidden' && value === 'true') return false
    if (key === 'X-GNOME-Autostart-enabled' && value === 'false') return false
  }
  return true
}

export interface LoginItemContext {
  platform: NodeJS.Platform
  packaged: boolean
  execPath: string
  appImage: string | undefined
  home: string
}

export interface LoginItemFs {
  mkdir: typeof mkdir
  writeFile: typeof writeFile
  rm: typeof rm
  stat: typeof stat
  readFile: typeof readFile
}

export interface LoginItemApp {
  getLoginItemSettings(
    options?: Electron.LoginItemSettingsOptions,
  ): Partial<Electron.LoginItemSettings>
  setLoginItemSettings(settings: Electron.Settings): void
}

export interface LoginItemDeps {
  fs?: Partial<LoginItemFs>
  app?: Partial<LoginItemApp>
}

export interface LoginItemState {
  available: boolean
  enabled: boolean | null
  requiresApproval: boolean
}

export interface LoginItemFailure {
  openAtLogin: boolean
  actualEnabled: boolean | null
  code: string | null
  detail: string | null
}

export interface LoginItemSyncResult {
  ok: boolean
  status: LoginItemStatus
  error: string | null
  failure: LoginItemFailure | null
}

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null
  const { code } = error as { code?: unknown }
  return typeof code === 'string' && code.length > 0 ? code : null
}

function errorDetail(error: unknown): string | null {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message: unknown }).message)
        : typeof error === 'string'
          ? error
          : ''
  const compact = raw.replace(/\s+/g, ' ').trim()
  return compact.length > 0 ? compact : null
}

function localizedFailureReason(code: string | null, detail: string | null): string | null {
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return t('settings.loginItem.reasons.permissionDenied')
    case 'EROFS':
      return t('settings.loginItem.reasons.readOnly')
    case 'ENOSPC':
      return t('settings.loginItem.reasons.noSpace')
    case 'EISDIR':
    case 'ERR_FS_EISDIR':
      return t('settings.loginItem.reasons.isDirectory')
    case 'ENOTDIR':
      return t('settings.loginItem.reasons.notDirectory')
    default:
      return detail
  }
}

/** Formats a failed login-item mutation in the active main-process locale. */
export function formatLoginItemFailure(failure: LoginItemFailure): string {
  const reason = localizedFailureReason(failure.code, failure.detail)
  if (failure.openAtLogin) {
    return reason
      ? t('settings.loginItem.enableFailed', { reason })
      : t('settings.loginItem.enableRejected')
  }
  if (failure.actualEnabled === false) {
    return reason
      ? t('settings.loginItem.disableFailed', { reason })
      : t('settings.loginItem.disableStillActiveRejected')
  }
  return reason
    ? t('settings.loginItem.disableStillActive', { reason })
    : t('settings.loginItem.disableStillActiveRejected')
}

export class LoginItemError extends Error {
  readonly failure: LoginItemFailure

  constructor(failure: LoginItemFailure) {
    super(formatLoginItemFailure(failure))
    this.name = 'LoginItemError'
    this.failure = failure
  }
}

function currentContext(): LoginItemContext {
  return {
    platform: process.platform,
    packaged: app.isPackaged,
    execPath: process.execPath,
    appImage: process.env['APPIMAGE'],
    home: app.getPath('home'),
  }
}

function resolveFs(overrides?: Partial<LoginItemFs>): LoginItemFs {
  return {
    mkdir: overrides?.mkdir ?? mkdir,
    writeFile: overrides?.writeFile ?? writeFile,
    rm: overrides?.rm ?? rm,
    stat: overrides?.stat ?? stat,
    readFile: overrides?.readFile ?? readFile,
  }
}

function resolveApp(overrides?: Partial<LoginItemApp>): LoginItemApp {
  return {
    getLoginItemSettings:
      overrides?.getLoginItemSettings ?? ((options) => app.getLoginItemSettings(options)),
    setLoginItemSettings:
      overrides?.setLoginItemSettings ?? ((settings) => app.setLoginItemSettings(settings)),
  }
}

function isSupportedPlatform(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux'
}

/** Queries the real operating-system login-item state for the given context. */
export async function readLoginItemState(
  context: LoginItemContext = currentContext(),
  deps: LoginItemDeps = {},
): Promise<LoginItemState> {
  if (!context.packaged || !isSupportedPlatform(context.platform)) {
    return { available: false, enabled: null, requiresApproval: false }
  }
  const loginApp = resolveApp(deps.app)
  if (context.platform === 'darwin') {
    try {
      const info = loginApp.getLoginItemSettings()
      const requiresApproval = info.status === 'requires-approval'
      const enabled = info.openAtLogin === true || info.status === 'enabled' || requiresApproval
      return { available: true, enabled, requiresApproval }
    } catch (error) {
      log.error('Could not read the login item status', error)
      return { available: true, enabled: null, requiresApproval: false }
    }
  }
  if (context.platform === 'win32') {
    try {
      const info = loginApp.getLoginItemSettings({ args: [OPENED_AT_LOGIN_FLAG] })
      return { available: true, enabled: info.openAtLogin === true, requiresApproval: false }
    } catch (error) {
      log.error('Could not read the login item status', error)
      return { available: true, enabled: null, requiresApproval: false }
    }
  }
  const fsOps = resolveFs(deps.fs)
  const path = autostartPath(context.home)
  try {
    const info = await fsOps.stat(path)
    if (!info.isFile() || info.size === 0) {
      return { available: true, enabled: false, requiresApproval: false }
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { available: true, enabled: false, requiresApproval: false }
    }
    log.error('Could not inspect the login item', error)
    return { available: true, enabled: null, requiresApproval: false }
  }
  try {
    const content = await fsOps.readFile(path, 'utf8')
    return {
      available: true,
      enabled: isLinuxDesktopEntryEnabled(content),
      requiresApproval: false,
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { available: true, enabled: false, requiresApproval: false }
    }
    // File exists and is non-empty even though its contents could not be read.
    return { available: true, enabled: true, requiresApproval: false }
  }
}

/**
 * Writes or removes the login item the setting asks for. A development build registers nothing,
 * since there is no installed app to start.
 */
export async function applyLoginItem(
  openAtLogin: boolean,
  context: LoginItemContext = currentContext(),
  deps: LoginItemDeps = {},
): Promise<void> {
  if (!context.packaged) return
  const loginApp = resolveApp(deps.app)
  if (context.platform === 'darwin') {
    loginApp.setLoginItemSettings({ openAtLogin })
    const state = await readLoginItemState(context, deps)
    if (state.enabled !== null && state.enabled !== openAtLogin) {
      throw new LoginItemError({
        openAtLogin,
        actualEnabled: state.enabled,
        code: null,
        detail: null,
      })
    }
    return
  }
  if (context.platform === 'win32') {
    loginApp.setLoginItemSettings({ openAtLogin, args: [OPENED_AT_LOGIN_FLAG] })
    const state = await readLoginItemState(context, deps)
    if (state.enabled !== null && state.enabled !== openAtLogin) {
      throw new LoginItemError({
        openAtLogin,
        actualEnabled: state.enabled,
        code: null,
        detail: null,
      })
    }
    return
  }
  if (context.platform !== 'linux') return
  const fsOps = resolveFs(deps.fs)
  const path = autostartPath(context.home)
  if (!openAtLogin) {
    try {
      const info = await fsOps.stat(path)
      if (!info.isFile()) return
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') return
      // Fall through to rm() so permission or I/O errors surface directly.
    }
    await fsOps.rm(path, { force: true })
    return
  }
  const exec = linuxExecPath(context.execPath, context.appImage)
  await fsOps.mkdir(dirname(path), { recursive: true })
  await fsOps.writeFile(path, autostartEntry(exec), 'utf8')
}

export type LoginItemSettingsTarget = Pick<SettingsStore, 'get' | 'update'>

/**
 * Serializes OS login-item writes, tracks the most recent sync failure, and keeps saved settings
 * aligned with the actual operating-system state when applying fails.
 */
export class LoginItemManager {
  private queue: Promise<void> = Promise.resolve()
  private generation = 0
  private lastFailure: LoginItemFailure | null = null

  constructor(
    private readonly resolveContext: () => LoginItemContext = currentContext,
    private readonly deps: LoginItemDeps = {},
  ) {}

  /** Applies `openAtLogin` to the OS in order and returns the resulting status and any error. */
  sync(openAtLogin: boolean, context?: LoginItemContext): Promise<LoginItemSyncResult> {
    const gen = ++this.generation
    const execute = async (): Promise<LoginItemSyncResult> => {
      const ctx = context ?? this.resolveContext()
      try {
        await applyLoginItem(openAtLogin, ctx, this.deps)
        if (this.generation === gen) this.lastFailure = null
        const state = await readLoginItemState(ctx, this.deps)
        return { ok: true, status: { ...state, error: null }, error: null, failure: null }
      } catch (error) {
        log.error('Could not update the login item', error)
        const state = await readLoginItemState(ctx, this.deps)
        const failure: LoginItemFailure =
          error instanceof LoginItemError
            ? { ...error.failure, actualEnabled: state.enabled }
            : {
                openAtLogin,
                actualEnabled: state.enabled,
                code: errorCode(error),
                detail: errorDetail(error),
              }
        if (this.generation === gen) this.lastFailure = failure
        const message = formatLoginItemFailure(failure)
        return { ok: false, status: { ...state, error: message }, error: message, failure }
      }
    }
    const run = this.queue.then(execute, execute)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** Reads the real OS login-item state after any in-flight sync finishes. */
  async status(context?: LoginItemContext): Promise<LoginItemStatus> {
    await this.queue
    const ctx = context ?? this.resolveContext()
    const state = await readLoginItemState(ctx, this.deps)
    if (!state.available) {
      this.lastFailure = null
      return { ...state, error: null }
    }
    if (
      this.lastFailure !== null &&
      state.enabled !== null &&
      state.enabled === this.lastFailure.openAtLogin
    ) {
      this.lastFailure = null
    }
    const error =
      this.lastFailure !== null
        ? formatLoginItemFailure({ ...this.lastFailure, actualEnabled: state.enabled })
        : null
    return { ...state, error }
  }

  /**
   * Applies an explicit settings toggle before persisting it. When applying fails, reconciles the
   * stored preference with the real OS state if they diverged and throws a localized error.
   */
  async applySettingsChange(
    openAtLogin: boolean,
    settings: LoginItemSettingsTarget,
    context?: LoginItemContext,
  ): Promise<LoginItemStatus> {
    const pending = this.sync(openAtLogin, context)
    const expectedGen = this.generation
    const result = await pending
    if (!result.ok) {
      if (
        this.generation === expectedGen &&
        result.status.enabled !== null &&
        settings.get().general.openAtLogin !== result.status.enabled
      ) {
        settings.update({ general: { openAtLogin: result.status.enabled } })
      }
      throw new LoginItemError(
        result.failure ?? {
          openAtLogin,
          actualEnabled: result.status.enabled,
          code: null,
          detail: null,
        },
      )
    }
    return result.status
  }

  /**
   * Synchronizes the OS login item on app startup and reconciles the saved preference if applying
   * fails and the actual OS state disagrees with `settings.json`.
   */
  async syncOnStartup(
    settings: LoginItemSettingsTarget,
    context?: LoginItemContext,
  ): Promise<LoginItemSyncResult> {
    // Settings that could not be read do not say what the user chose.
    if (settings.get().unread) {
      return { ok: true, status: await this.status(context), error: null, failure: null }
    }
    const pending = this.sync(settings.get().general.openAtLogin, context)
    const expectedGen = this.generation
    const result = await pending
    if (
      !result.ok &&
      this.generation === expectedGen &&
      result.status.enabled !== null &&
      settings.get().general.openAtLogin !== result.status.enabled
    ) {
      settings.update({ general: { openAtLogin: result.status.enabled } })
    }
    return result
  }
}

const defaultManager = new LoginItemManager()

/** What Settings › General › Open at login says about the item right now. */
export function loginItemStatus(): Promise<LoginItemStatus> {
  return defaultManager.status()
}

/** Applies a login-item setting to the OS and returns whether it succeeded and the real state. */
export function syncLoginItem(openAtLogin: boolean): Promise<LoginItemSyncResult> {
  return defaultManager.sync(openAtLogin)
}

/** Applies an explicit login-item change, reconciling settings and throwing on OS failure. */
export function applyLoginItemChange(
  openAtLogin: boolean,
  settings: LoginItemSettingsTarget,
): Promise<LoginItemStatus> {
  return defaultManager.applySettingsChange(openAtLogin, settings)
}

/** Synchronizes the login item at startup and reconciles `settings.json` on OS mismatch. */
export function syncLoginItemOnStartup(
  settings: LoginItemSettingsTarget,
): Promise<LoginItemSyncResult> {
  return defaultManager.syncOnStartup(settings)
}
