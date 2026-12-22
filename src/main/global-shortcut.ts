// Desktop global shortcuts: showing or hiding the main Kettu window, and capturing an area.

import {
  normalizeShortcut,
  toElectronAccelerator,
  validateGlobalShortcut,
  type GlobalShortcutStatus,
} from '@shared/shortcuts'
import { createLogger } from './log'

const log = createLogger('global-shortcut')

/** Minimal Electron `globalShortcut` subset for registering and unregistering one accelerator. */
export interface GlobalShortcutRegistry {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}

/** Minimal main-window surface inspected and toggled by the global shortcut. */
export interface ToggleableWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
  isFocused(): boolean
  hide(): void
}

export interface ToggleWindowActions {
  platform: NodeJS.Platform
  isQuitting(): boolean
  isAppHidden(): boolean
  currentWindow(): ToggleableWindow | null
  hideApp?(): void
  showApp?(): void
  focusApp?(): void
  showMainWindow(): void
}

/** Whether the desktop process runs inside a Linux Wayland session. */
export function isWaylandSession(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== 'linux') return false
  const type = env.XDG_SESSION_TYPE?.toLowerCase()
  if (type === 'wayland') return true
  if (type === 'x11') return false
  return Boolean(env.WAYLAND_DISPLAY)
}

/**
 * Toggles the Kettu main window:
 * - When visible and focused, hides it (`app.hide()` on macOS so focus returns to the previous app,
 *   `window.hide()` on Windows/Linux).
 * - Otherwise unhides/shows and focuses the main window via `showMainWindow()`.
 */
export function toggleMainWindow(actions: ToggleWindowActions): 'hidden' | 'shown' | 'ignored' {
  if (actions.isQuitting()) return 'ignored'
  const window = actions.currentWindow()
  const visibleAndFocused =
    window !== null &&
    !window.isDestroyed() &&
    !actions.isAppHidden() &&
    window.isVisible() &&
    !window.isMinimized() &&
    window.isFocused()

  if (visibleAndFocused) {
    if (actions.platform === 'darwin' && actions.hideApp) actions.hideApp()
    else window.hide()
    return 'hidden'
  }

  if (actions.platform === 'darwin' && actions.isAppHidden()) {
    actions.showApp?.()
  }
  actions.showMainWindow()
  if (actions.platform === 'darwin') {
    actions.focusApp?.()
  }
  return 'shown'
}

export interface GlobalShortcutDeps {
  /** What the shortcut does, for the log. */
  name: string
  registry: GlobalShortcutRegistry
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  onTrigger(): void
  onStatusChange?(status: GlobalShortcutStatus): void
}

function sameStatus(a: GlobalShortcutStatus, b: GlobalShortcutStatus): boolean {
  return a.shortcut === b.shortcut && a.state === b.state && a.wayland === b.wayland
}

/** Owns the registration of one user-configured global shortcut and reports its status. */
export class GlobalShortcut {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private registeredAccelerator: string | null = null
  private currentStatus: GlobalShortcutStatus

  constructor(private readonly deps: GlobalShortcutDeps) {
    this.platform = deps.platform ?? process.platform
    this.env = deps.env ?? process.env
    this.currentStatus = {
      shortcut: '',
      state: 'disabled',
      wayland: isWaylandSession(this.platform, this.env),
    }
  }

  status(): GlobalShortcutStatus {
    return { ...this.currentStatus }
  }

  /** Synchronizes OS registration with the configured shortcut string. */
  sync(rawShortcut: string): GlobalShortcutStatus {
    const wayland = isWaylandSession(this.platform, this.env)

    if (!rawShortcut) {
      this.unregisterCurrent()
      return this.commit({ shortcut: '', state: 'disabled', wayland })
    }

    const checked = validateGlobalShortcut(rawShortcut, this.platform)
    if (!checked.ok) {
      this.unregisterCurrent()
      const display = normalizeShortcut(rawShortcut) ?? rawShortcut
      log.warn(
        `Skipping invalid global ${this.deps.name} shortcut "${display}" (${checked.reason})`,
      )
      return this.commit({ shortcut: display, state: 'error', wayland })
    }

    const accelerator = toElectronAccelerator(checked.normalized, this.platform)
    if (
      this.registeredAccelerator === accelerator &&
      this.currentStatus.shortcut === checked.normalized &&
      this.currentStatus.state === 'registered'
    ) {
      return this.commit({ shortcut: checked.normalized, state: 'registered', wayland })
    }

    this.unregisterCurrent()

    try {
      const ok = this.deps.registry.register(accelerator, () => this.deps.onTrigger())
      if (ok) {
        this.registeredAccelerator = accelerator
        return this.commit({ shortcut: checked.normalized, state: 'registered', wayland })
      }
      log.warn(
        `Global ${this.deps.name} shortcut "${accelerator}" could not be registered (already in use)`,
      )
      return this.commit({ shortcut: checked.normalized, state: 'conflict', wayland })
    } catch (error) {
      log.warn(
        `Could not register global ${this.deps.name} shortcut "${accelerator}": ${String(error)}`,
      )
      return this.commit({ shortcut: checked.normalized, state: 'error', wayland })
    }
  }

  /** Retries OS registration when a configured shortcut failed due to conflict or error. */
  retry(): GlobalShortcutStatus {
    if (
      this.currentStatus.shortcut &&
      (this.currentStatus.state === 'conflict' || this.currentStatus.state === 'error')
    ) {
      return this.sync(this.currentStatus.shortcut)
    }
    return this.status()
  }

  /** Unregisters only this shortcut on app shutdown without affecting other global shortcuts. */
  dispose(): void {
    this.unregisterCurrent()
  }

  private unregisterCurrent(): void {
    if (!this.registeredAccelerator) return
    const previous = this.registeredAccelerator
    this.registeredAccelerator = null
    try {
      this.deps.registry.unregister(previous)
    } catch (error) {
      log.warn(
        `Could not unregister global ${this.deps.name} shortcut "${previous}": ${String(error)}`,
      )
    }
  }

  private commit(next: GlobalShortcutStatus): GlobalShortcutStatus {
    if (!sameStatus(this.currentStatus, next)) {
      this.currentStatus = next
      this.deps.onStatusChange?.({ ...next })
    }
    return this.status()
  }
}
