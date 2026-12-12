// Theme safe mode and automatic crash/hang recovery persisted across launches.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BUILTIN_THEME_ID, THEME_ID, type ThemeSafeModeState } from '@shared/themes'

export const THEME_HEALTH_FILE = 'theme-health.json'
/** Crashes or hangs within this window after applying a theme count against that theme. */
export const THEME_STABILITY_MS = 15_000
/** Repeated incidents within the stability window trigger fallback to the built-in theme. */
export const THEME_INCIDENT_THRESHOLD = 2

export interface ThemeHealthFallback {
  themeId: string
  themeName: string
  reason: 'crash' | 'hang'
  at: number
}

export interface ThemeHealthRecord {
  version: 1
  activeThemeId: string | null
  activeThemeName: string | null
  appliedAt: number
  booting: boolean
  incidents: number
  fallback: ThemeHealthFallback | null
}

export interface ThemeSafeModeLaunchDecision {
  safeMode: ThemeSafeModeState | null
  /** True when the persisted `appearance.colorTheme` setting should be reset to built-in. */
  resetChosenToBuiltin: boolean
}

export interface ThemeSafeModeGuardDeps {
  file: string
  now?: () => number
  stabilityMs?: number
  threshold?: number
  readText?: (file: string) => string | null
  writeText?: (file: string, content: string) => void
}

const EMPTY_RECORD: ThemeHealthRecord = {
  version: 1,
  activeThemeId: null,
  activeThemeName: null,
  appliedAt: 0,
  booting: false,
  incidents: 0,
  fallback: null,
}

/** Whether process arguments explicitly request starting in theme safe mode. */
export function hasSafeThemeFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === '--') break
    if (arg === '--safe-theme' || arg === '--safe-mode') return true
    if (arg.startsWith('--safe-theme=') || arg.startsWith('--safe-mode=')) {
      const value = arg.slice(arg.indexOf('=') + 1).toLowerCase()
      if (value !== '0' && value !== 'false' && value !== 'off' && value !== '') return true
    }
  }
  return false
}

/** Keyboard shortcut matcher for Electron `before-input-event` (`Cmd/Ctrl+Alt+Shift+T`). */
export function isSafeThemeInput(
  input: {
    type: string
    key: string
    code?: string
    control?: boolean
    meta?: boolean
    alt?: boolean
    shift?: boolean
  },
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (input.type !== 'keyDown') return false
  const mod =
    platform === 'darwin'
      ? Boolean(input.meta) && !input.control
      : Boolean(input.control) && !input.meta
  if (!mod || !input.alt || !input.shift) return false
  return input.code === 'KeyT' || input.key.toLowerCase() === 't'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseHealthRecord(text: string | null): ThemeHealthRecord {
  if (!text) return { ...EMPTY_RECORD }
  try {
    const raw: unknown = JSON.parse(text)
    if (!isRecord(raw) || raw['version'] !== 1) return { ...EMPTY_RECORD }
    const activeThemeId =
      typeof raw['activeThemeId'] === 'string' && THEME_ID.test(raw['activeThemeId'])
        ? raw['activeThemeId']
        : null
    const activeThemeName =
      typeof raw['activeThemeName'] === 'string' && raw['activeThemeName'].trim().length > 0
        ? raw['activeThemeName'].trim().slice(0, 80)
        : null
    const appliedAt =
      typeof raw['appliedAt'] === 'number' && Number.isFinite(raw['appliedAt'])
        ? raw['appliedAt']
        : 0
    const booting = raw['booting'] === true
    const incidents =
      typeof raw['incidents'] === 'number' &&
      Number.isInteger(raw['incidents']) &&
      raw['incidents'] >= 0
        ? raw['incidents']
        : 0
    let fallback: ThemeHealthFallback | null = null
    if (isRecord(raw['fallback'])) {
      const fb = raw['fallback']
      const themeId =
        typeof fb['themeId'] === 'string' && THEME_ID.test(fb['themeId']) ? fb['themeId'] : null
      const themeName =
        typeof fb['themeName'] === 'string' && fb['themeName'].trim().length > 0
          ? fb['themeName'].trim().slice(0, 80)
          : themeId
      const reason = fb['reason'] === 'hang' ? 'hang' : fb['reason'] === 'crash' ? 'crash' : null
      const at = typeof fb['at'] === 'number' && Number.isFinite(fb['at']) ? fb['at'] : 0
      if (themeId && themeName && reason) {
        fallback = { themeId, themeName, reason, at }
      }
    }
    return {
      version: 1,
      activeThemeId,
      activeThemeName,
      appliedAt,
      booting,
      incidents,
      fallback,
    }
  } catch {
    return { ...EMPTY_RECORD }
  }
}

function defaultReadText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

// Synchronous atomic write ensures crash/hang markers survive an immediate process crash.
function defaultWriteText(file: string, content: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
  } catch {
    // Failure to record health must never block app launch or theme recovery.
  }
}

export function themeHealthFile(userDataPath: string): string {
  return join(userDataPath, THEME_HEALTH_FILE)
}

export class ThemeSafeModeGuard {
  private readonly now: () => number
  private readonly stabilityMs: number
  private readonly threshold: number
  private readonly writeText: (file: string, content: string) => void
  private record: ThemeHealthRecord

  constructor(private readonly deps: ThemeSafeModeGuardDeps) {
    this.now = deps.now ?? Date.now
    this.stabilityMs = deps.stabilityMs ?? THEME_STABILITY_MS
    this.threshold = deps.threshold ?? THEME_INCIDENT_THRESHOLD
    this.writeText = deps.writeText ?? defaultWriteText
    const readText = deps.readText ?? defaultReadText
    this.record = parseHealthRecord(readText(deps.file))
  }

  /** Evaluates launch flags and prior crash/hang records before the first window opens. */
  evaluateLaunch(options: {
    chosenId: string
    chosenName: string | null
    flag: boolean
  }): ThemeSafeModeLaunchDecision {
    if (options.flag) {
      this.record = { ...this.record, booting: false }
      this.persist()
      return {
        safeMode: {
          active: true,
          reason: 'flag',
          ...(options.chosenId !== BUILTIN_THEME_ID
            ? {
                themeId: options.chosenId,
                themeName: options.chosenName ?? options.chosenId,
              }
            : {}),
        },
        resetChosenToBuiltin: false,
      }
    }

    if (this.record.fallback) {
      const { themeId, themeName, reason } = this.record.fallback
      this.record = { ...EMPTY_RECORD }
      this.persist()
      return {
        safeMode: { active: true, reason, themeId, themeName },
        resetChosenToBuiltin: options.chosenId === themeId,
      }
    }

    const { chosenId, chosenName } = options
    if (
      chosenId !== BUILTIN_THEME_ID &&
      this.record.booting &&
      this.record.activeThemeId === chosenId
    ) {
      const nextIncidents = this.record.incidents + 1
      if (nextIncidents >= this.threshold) {
        const themeName = chosenName ?? this.record.activeThemeName ?? chosenId
        this.record = { ...EMPTY_RECORD }
        this.persist()
        return {
          safeMode: { active: true, reason: 'crash', themeId: chosenId, themeName },
          resetChosenToBuiltin: true,
        }
      }
      this.record = {
        version: 1,
        activeThemeId: chosenId,
        activeThemeName: chosenName ?? this.record.activeThemeName ?? chosenId,
        appliedAt: this.now(),
        booting: true,
        incidents: nextIncidents,
        fallback: null,
      }
      this.persist()
      return { safeMode: null, resetChosenToBuiltin: false }
    }

    if (chosenId !== BUILTIN_THEME_ID) {
      const carryIncidents = this.record.activeThemeId === chosenId ? this.record.incidents : 0
      this.record = {
        version: 1,
        activeThemeId: chosenId,
        activeThemeName: chosenName ?? chosenId,
        appliedAt: this.now(),
        booting: true,
        incidents: carryIncidents,
        fallback: null,
      }
      this.persist()
    } else if (this.record.booting || this.record.activeThemeId !== null) {
      this.record = { ...EMPTY_RECORD }
      this.persist()
    }

    return { safeMode: null, resetChosenToBuiltin: false }
  }

  /** Starts a fresh stability window whenever a non-built-in theme is applied at runtime. */
  noteThemeApplied(themeId: string, themeName: string | null): void {
    if (themeId === BUILTIN_THEME_ID) {
      if (this.record.activeThemeId !== null || this.record.booting) {
        this.record = {
          ...this.record,
          activeThemeId: null,
          activeThemeName: null,
          booting: false,
          incidents: 0,
        }
        this.persist()
      }
      return
    }
    const sameTheme = this.record.activeThemeId === themeId
    this.record = {
      version: 1,
      activeThemeId: themeId,
      activeThemeName: themeName ?? themeId,
      appliedAt: this.now(),
      booting: true,
      incidents: sameTheme ? this.record.incidents : 0,
      fallback: null,
    }
    this.persist()
  }

  /**
   * Records a renderer crash or hang. Returns a safe-mode fallback state once the active theme
   * fails repeatedly inside its stability window; returns null otherwise.
   */
  noteIncident(kind: 'crash' | 'hang'): ThemeSafeModeState | null {
    const { activeThemeId, activeThemeName, appliedAt, booting } = this.record
    if (!activeThemeId || activeThemeId === BUILTIN_THEME_ID) return null
    const withinWindow = booting || this.now() - appliedAt <= this.stabilityMs
    if (!withinWindow) return null

    const nextIncidents = this.record.incidents + 1
    if (nextIncidents >= this.threshold) {
      const themeName = activeThemeName ?? activeThemeId
      this.record = {
        version: 1,
        activeThemeId: null,
        activeThemeName: null,
        appliedAt: 0,
        booting: false,
        incidents: 0,
        fallback: { themeId: activeThemeId, themeName, reason: kind, at: this.now() },
      }
      this.persist()
      return { active: true, reason: kind, themeId: activeThemeId, themeName }
    }

    // Clear `booting` so a subsequent restart does not double-count this already recorded incident.
    this.record = {
      ...this.record,
      booting: false,
      incidents: nextIncidents,
      appliedAt: this.now(),
    }
    this.persist()
    return null
  }

  /** Marks the currently applied theme stable once the window stays responsive past the window. */
  markHealthy(): void {
    if (!this.record.booting && this.record.incidents === 0) return
    this.record = {
      ...this.record,
      booting: false,
      incidents: 0,
    }
    this.persist()
  }

  /** Clears `booting` on clean app shutdown so normal quick exits never count as crashes. */
  markCleanExit(): void {
    if (!this.record.booting) return
    this.record = { ...this.record, booting: false }
    this.persist()
  }

  /** Clears any pending persisted fallback marker after recovery is acknowledged. */
  clearFallback(): void {
    if (!this.record.fallback && !this.record.booting && this.record.incidents === 0) return
    this.record = { ...EMPTY_RECORD }
    this.persist()
  }

  private persist(): void {
    this.writeText(this.deps.file, `${JSON.stringify(this.record, null, 2)}\n`)
  }
}
