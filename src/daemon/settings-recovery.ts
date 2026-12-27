// Startup environment overrides, change fan-out, and periodic/on-demand recovery for an unreadable
// settings.json in the headless daemon. Consolidates recovery + env re-application into one atomic
// broadcast so hosts and connected clients never observe un-overridden intermediate settings.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { SettingsFile } from '@shared/settings'
import type { Logger } from '../main/log'
import type { SettingsListener, SettingsStore } from '../main/settings'
import type { SettingsSection } from '../main/settings-schema'
import { retryUnread } from '../main/unread-files'
import type { ControlHandlers } from './control'
import { applyDaemonEnvSettings } from './env-settings'

/** Default interval between background retries when settings.json was unreadable at startup. */
export const DEFAULT_UNREAD_SETTINGS_RETRY_MS = 30_000

const SETTINGS_CONTROL_METHODS = [
  'status',
  'direct.get',
  'direct.port',
  'direct.add',
  'direct.remove',
  'direct.listen',
  'direct.web',
  'web-admin.get',
  'web-admin.set',
  'terminal.get',
  'terminal.set',
  'relay.get',
  'relay.use',
  'relay.add',
  'relay.remove',
  'relay.toggle',
  'relay.order',
  'relay.mode',
  'relay.set',
  'proxy.get',
  'proxy.set',
  'report.build',
  'verbose.set',
  'mcp.external.set',
  'agents.cli.get',
  'agents.cli.set',
] as const satisfies readonly (keyof ControlHandlers)[]

export interface DaemonSettingsRecoveryOptions {
  settings: SettingsStore
  dataPath: string
  env: NodeJS.ProcessEnv
  log: Pick<Logger, 'info' | 'warn' | 'error'>
  intervalMs?: number
  isStopping: () => boolean
  /** Overridable for unit tests. */
  retryUnread?: () => Promise<string[]>
  /** Overridable fast readability pre-probe for unit tests. */
  canReadSettings?: (settingsPath: string) => Promise<boolean>
}

export interface DaemonSettingsRecovery {
  /** Whether settings.json is still running on unread stand-in defaults. */
  isUnread(): boolean
  /**
   * True when `KETTU_DIRECT_LISTEN` was invalid and saved `remote.direct.listen` was `null`,
   * keeping direct listening blocked in memory until the user configures a valid listen list.
   */
  readonly directListenBlockedByInvalidEnv: boolean
  /** Clears the in-memory direct-listen block after an explicit `direct.listen` command. */
  clearDirectListenBlocked(): void
  /** Subscribes to settings updates, delivering one consolidated notification after unread recovery. */
  onChange(listener: SettingsListener): () => void
  /** Starts periodic recovery polling while settings.json is unread. */
  start(): void
  /** Stops periodic recovery polling; safe to call multiple times. */
  stop(): void
  /**
   * Attempts recovery once `settings.json` appears readable (or missing), coalescing concurrent
   * callers onto one in-flight attempt. Returns true when settings transitioned from unread to read.
   */
  retryNow(): Promise<boolean>
}

/**
 * Single non-retrying readability probe so on-demand control RPCs fail fast while `settings.json`
 * remains unreadable instead of paying `readJsonFile()`'s full 1-second backoff on every call.
 */
export async function canReadSettingsFile(settingsPath: string): Promise<boolean> {
  try {
    await readFile(settingsPath, 'utf8')
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export function createDaemonSettingsRecovery(
  options: DaemonSettingsRecoveryOptions,
): DaemonSettingsRecovery {
  const { settings, dataPath, env, log, isStopping } = options
  const intervalMs = options.intervalMs ?? DEFAULT_UNREAD_SETTINGS_RETRY_MS
  const runRetryUnread = options.retryUnread ?? retryUnread
  const canRead = options.canReadSettings ?? canReadSettingsFile
  const settingsPath = path.join(dataPath, 'settings.json')

  const listeners = new Set<SettingsListener>()
  let recovering = false
  let pendingSections = new Set<SettingsSection>()
  let timer: NodeJS.Timeout | null = null
  let inFlight: Promise<boolean> | null = null

  let directListenBlockedByInvalidEnv = applyDaemonEnvSettings(
    settings,
    env,
    log,
  ).directListenBlockedByInvalidEnv
  let lastSavedListen = JSON.stringify(settings.get().remote.direct.listen ?? null)

  const notify = (next: SettingsFile, changed: Set<SettingsSection>): void => {
    for (const listener of listeners) {
      try {
        listener(next, changed)
      } catch (error) {
        log.error('A daemon settings listener failed', error)
      }
    }
  }

  settings.onChange((next, changed) => {
    if (recovering) {
      for (const section of changed) pendingSections.add(section)
      return
    }
    if (changed.has('remote')) {
      const nextSavedListen = JSON.stringify(next.remote.direct.listen ?? null)
      if (nextSavedListen !== lastSavedListen) {
        lastSavedListen = nextSavedListen
        directListenBlockedByInvalidEnv = false
      }
    }
    notify(next, changed)
  })

  const stop = (): void => {
    if (!timer) return
    clearInterval(timer)
    timer = null
  }

  const runRetry = async (): Promise<boolean> => {
    if (!settings.unread || isStopping()) {
      stop()
      return false
    }
    const readable = await canRead(settingsPath).catch(() => false)
    if (!readable || !settings.unread || isStopping()) return false

    recovering = true
    pendingSections = new Set<SettingsSection>()
    let recovered = false
    let nextBlocked = false
    try {
      await runRetryUnread()
      if (!settings.unread && !isStopping()) {
        recovered = true
        if (!settings.get().remote.enabled) {
          settings.update({ remote: { enabled: true } })
        }
        nextBlocked = applyDaemonEnvSettings(settings, env, log).directListenBlockedByInvalidEnv
      }
    } finally {
      recovering = false
    }

    if (recovered && !isStopping()) {
      stop()
      const next = settings.get()
      directListenBlockedByInvalidEnv = nextBlocked
      lastSavedListen = JSON.stringify(next.remote.direct.listen ?? null)
      const sections = new Set<SettingsSection>(pendingSections)
      // Always reconcile core daemon sections on recovery even when a field matches the stand-in.
      sections.add('general')
      sections.add('marketplace')
      sections.add('remote')
      sections.add('proxy')
      log.info('Recovered unreadable settings.json; re-applied daemon environment overrides')
      notify(next, sections)
    }
    return recovered
  }

  const retryNow = (): Promise<boolean> => {
    if (!settings.unread || isStopping()) {
      stop()
      return Promise.resolve(false)
    }
    inFlight ??= runRetry().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  const start = (): void => {
    if (timer || !settings.unread || isStopping()) return
    timer = setInterval(() => {
      void retryNow()
    }, intervalMs)
    timer.unref?.()
  }

  return {
    isUnread: () => settings.unread,
    get directListenBlockedByInvalidEnv() {
      return directListenBlockedByInvalidEnv
    },
    clearDirectListenBlocked: () => {
      directListenBlockedByInvalidEnv = false
    },
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start,
    stop,
    retryNow,
  }
}

/** Wraps settings-related control handlers so unreadable settings recover on demand before running. */
export function withUnreadSettingsRecovery(
  handlers: ControlHandlers,
  getRecovery: () => DaemonSettingsRecovery | null,
): ControlHandlers {
  const wrapped: ControlHandlers = { ...handlers }
  const wrap = <M extends keyof ControlHandlers>(method: M): void => {
    const original = handlers[method]
    wrapped[method] = (async (params, connection) => {
      const recovery = getRecovery()
      if (recovery?.isUnread()) await recovery.retryNow()
      return original(params, connection)
    }) as ControlHandlers[M]
  }
  for (const method of SETTINGS_CONTROL_METHODS) wrap(method)
  return wrapped
}
