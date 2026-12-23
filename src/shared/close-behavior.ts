// What closing the last window does on Windows and Linux: quit, hide or minimize.

import type { SettingsFile, SettingsPatch } from './settings'

export const CLOSE_BEHAVIORS = ['quit', 'hide', 'minimize'] as const
export type CloseBehavior = (typeof CLOSE_BEHAVIORS)[number]

type CloseSettings = {
  general: Pick<SettingsFile['general'], 'background' | 'minimizeOnClose' | 'trayIcon'>
  remote: Pick<SettingsFile['remote'], 'enabled'>
}

/** Whether a choice may be made now. */
export function closeBehaviorAvailable(choice: CloseBehavior, settings: CloseSettings): boolean {
  // Devices reach the computer only while Kettu runs.
  if (choice === 'quit') return !settings.remote.enabled
  // Without the icon nothing would bring a hidden window back.
  if (choice === 'hide') return settings.general.trayIcon
  return true
}

/**
 * What closing the last window does now. The saved choice stays as it is while remote access or the
 * missing tray icon rules it out, and counts again after. `keepRunning` rules out quitting too.
 */
export function closeBehavior(settings: CloseSettings, keepRunning = false): CloseBehavior {
  const { background, minimizeOnClose, trayIcon } = settings.general
  if (!background && !settings.remote.enabled && !keepRunning) return 'quit'
  return minimizeOnClose || !trayIcon ? 'minimize' : 'hide'
}

/**
 * The patch that saves a choice. `background` keeps the meaning it has in 0.1.98 and earlier, which
 * sync it: they take minimizing as running in the background, and skip `minimizeOnClose`.
 */
export function closeBehaviorPatch(choice: CloseBehavior): SettingsPatch {
  return {
    general: { background: choice !== 'quit', minimizeOnClose: choice === 'minimize' },
  }
}

/** The patch for a choice an agent or the user asks for; throws while it may not be made. */
export function chooseCloseBehavior(choice: CloseBehavior, settings: CloseSettings): SettingsPatch {
  if (!closeBehaviorAvailable(choice, settings)) {
    throw new Error(
      choice === 'quit'
        ? 'closing the window cannot quit Kettu while remote access is on.'
        : 'the window cannot hide while the tray icon is turned off.',
    )
  }
  return closeBehaviorPatch(choice)
}
