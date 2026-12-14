// The windows main draws while a session uses the computer and Kettu is in the background: the
// light and the agent's pointer around the real window, and the label at the top of the screen.

import type { ComputerAct, ComputerControl } from './computer-use'
import type { KettuApi } from './ipc'
import type { Locale } from './locale'
import type { RemoteDesktopIndicatorState } from './remote-desktop'
import type { SettingsFile } from './settings'
import type { ThemesState } from './themes'

/** Which of the two windows a page is. */
export type ComputerOverlayPart = 'light' | 'label'

/** What a page draws, which main sends whole whenever any of it changes. */
export interface ComputerOverlayState {
  agentId: string
  agentName: string
  /** When held by an Agent on another paired computer, that computer's display name. */
  sourceHostName?: string | null
  /** When a local Agent on this computer is controlling a paired remote computer, its display name. */
  targetHostName?: string | null
  /** The app it uses; null before its first. */
  app: string | null
  /** The app's icon as a data URL; null until main has read it, or when it has none. */
  appIcon: string | null
  control: ComputerControl
  act: ComputerAct | null
  /**
   * The light's window: the real window's size in points and the room around it the light takes.
   * Inside draws the light along the window's inner edges, for one that fills its screen.
   */
  frame: { width: number; height: number; pad: number; inside: boolean } | null
  /** Active Remote Desktop viewer indicator; when non-null, takes precedence as a non-dismissible top pill. */
  remoteDesktop?: RemoteDesktopIndicatorState | null
}

/** A label button. */
export type ComputerOverlayAction =
  'take-over' | 'hand-back' | 'stop' | 'rd-read-only' | 'rd-disconnect'

export function isComputerOverlayAction(value: unknown): value is ComputerOverlayAction {
  return (
    value === 'take-over' ||
    value === 'hand-back' ||
    value === 'stop' ||
    value === 'rd-read-only' ||
    value === 'rd-disconnect'
  )
}

/**
 * What the overlay preload exposes as window.kettu: the settings and themes it reads to look as
 * the window does, so the shared settings, theme and language code runs unchanged, and its state.
 */
export interface ComputerOverlayApi {
  platform: KettuApi['platform']
  client: 'desktop'
  systemLocale: Locale
  part: ComputerOverlayPart
  settings: {
    get(): Promise<SettingsFile>
    onChanged(listener: (settings: SettingsFile) => void): () => void
  }
  themes: {
    get(): Promise<ThemesState>
    onChanged(listener: (state: ThemesState) => void): () => void
  }
  onState(listener: (state: ComputerOverlayState) => void): () => void
  act(action: ComputerOverlayAction): void
  /** The label's size in CSS pixels, which its window takes; `tucked` pins flush to the top edge. */
  resize(width: number, height: number, tucked?: boolean): void
  /** Moves the floating label horizontally by `deltaX` CSS pixels, clamped to the display work area. */
  dragX(deltaX: number): void
  /** Re-centers the floating label horizontally on its display work area. */
  resetPosition(): void
}

export const COMPUTER_OVERLAY_CHANNELS = {
  state: 'computer-overlay:state',
  action: 'computer-overlay:action',
  resize: 'computer-overlay:resize',
  dragX: 'computer-overlay:drag-x',
  resetPosition: 'computer-overlay:reset-position',
  settings: 'computer-overlay:settings',
  settingsChanged: 'computer-overlay:settings-changed',
  themes: 'computer-overlay:themes',
  themesChanged: 'computer-overlay:themes-changed',
} as const
