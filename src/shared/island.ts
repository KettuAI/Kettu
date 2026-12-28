// How the macOS notch island runs, as Settings › Notifications shows it beside its switch.

export type IslandState =
  /** Turned off, or not on this system. */
  | { state: 'off' }
  | { state: 'starting' }
  | { state: 'running' }
  /**
   * Stopped: it crashed three times within a minute, it and Kettu speak different protocol
   * versions, or this build has no helper. Notifications show as before.
   */
  | { state: 'failed'; reason: 'crashed' | 'protocol' | 'missing' }

/** A connected macOS display as listed in Dynamic Island's Display setting. */
export interface IslandDisplayInfo {
  /** macOS CGDirectDisplayID (matches Electron Display.id on darwin). */
  id: number
  /** Localized OS display name; may be empty when unavailable. */
  name: string
  /** Logical point width. */
  width: number
  /** Logical point height. */
  height: number
  /** Primary display holding the main menu bar. */
  primary: boolean
  /** Built-in laptop display. */
  internal: boolean
}
