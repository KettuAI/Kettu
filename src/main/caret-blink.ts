// Whether the system's text caret blinks as usual, so that the page may blink it on its own beat.
// Chromium follows these settings but tells neither Electron nor the page what it read. Whatever
// cannot be read for sure counts as unusual, and the page then leaves the caret to Chromium.

import { win32 } from 'node:path'
import type { Platform } from '@shared/platform'

/** The rates of a system nobody changed: Chromium's own on macOS, Windows' and GTK's. */
const MAC_MS = 500
const WINDOWS_MS = 530
const GTK_MS = 600

/** Chromium takes a longer time for a caret that does not blink. */
const MAC_LONGEST_MS = 60_000

// "Prefer non-blinking cursor" came with macOS 15. Electron cannot call the function that tells.
const MAC_NON_BLINKING_SINCE = 15
const MAC_NON_BLINKING = `ObjC.import('Foundation')
$.NSBundle.bundleWithPath('/System/Library/Frameworks/Accessibility.framework').load
ObjC.bindFunction('AXPrefersNonBlinkingTextInsertionIndicator', ['bool', []])
$.AXPrefersNonBlinkingTextInsertionIndicator()`

export interface CaretSystem {
  platform: Platform
  env: Partial<Record<string, string>>
  /** The version of macOS, such as "15.1". */
  macVersion: () => string
  /** A whole number of macOS's user defaults, 0 when it is not set. */
  macDefault: (key: string) => number
  /** What a program printed; empty when it failed. */
  output: (command: string, args: string[]) => Promise<string>
}

async function macBlink(system: CaretSystem): Promise<number | null> {
  // As Chromium's TextInsertionCaretBlinkPeriodFromDefaults reads them.
  const on = system.macDefault('NSTextInsertionPointBlinkPeriodOn')
  const off = system.macDefault('NSTextInsertionPointBlinkPeriodOff')
  const unset = (on === 0 && off === 0) || on < 0 || off < 0
  if (!unset && (on > MAC_LONGEST_MS || Math.floor((on + off) / 2) !== MAC_MS)) return null
  const major = Number.parseInt(system.macVersion(), 10)
  if (major < MAC_NON_BLINKING_SINCE) return MAC_MS
  const still = await system.output('/usr/bin/osascript', [
    '-l',
    'JavaScript',
    '-e',
    MAC_NON_BLINKING,
  ])
  return still.trim() === 'false' ? MAC_MS : null
}

async function windowsBlink(system: CaretSystem): Promise<number | null> {
  const reg = win32.join(system.env['SystemRoot'] || 'C:\\Windows', 'System32', 'reg.exe')
  const key = 'HKCU\\Control Panel\\Desktop'
  // -1 is a caret that does not blink.
  const text = await system.output(reg, ['query', key, '/v', 'CursorBlinkRate'])
  const rate = /CursorBlinkRate\s+REG_SZ\s+(-?\d+)\s*$/m.exec(text)?.[1]
  return Number(rate) === WINDOWS_MS ? WINDOWS_MS : null
}

async function linuxBlink(system: CaretSystem): Promise<number | null> {
  // Other desktops hand GTK the setting in ways of their own, so theirs is not known for sure.
  const desktops = (system.env['XDG_CURRENT_DESKTOP'] ?? '').toUpperCase().split(':')
  if (!desktops.includes('GNOME')) return null
  const schema = 'org.gnome.desktop.interface'
  const text = await system.output('gsettings', ['list-recursively', schema])
  const blinks = /\scursor-blink (true|false)\s*$/m.exec(text)?.[1]
  // The time of a whole turn, shown and hidden.
  const turn = /\scursor-blink-time (\d+)\s*$/m.exec(text)?.[1]
  return blinks === 'true' && Number(turn) / 2 === GTK_MS ? GTK_MS : null
}

/** How long the caret shows and hides when that is the system's usual rate, or null. */
export async function usualCaretBlink(system: CaretSystem): Promise<number | null> {
  if (system.platform === 'darwin') return macBlink(system)
  if (system.platform === 'win32') return windowsBlink(system)
  if (system.platform === 'linux') return linuxBlink(system)
  return null
}

/**
 * Answers what `read` last gave and has it read again behind that, as it starts a program for a
 * setting that seldom changes. Only the first answer waits; `changed` gets a later one that differs.
 */
export function keptBlink(
  read: () => Promise<number | null>,
  changed: (ms: number | null) => void,
): () => Promise<number | null> {
  let last: number | null | undefined
  let reading: Promise<number | null> | null = null
  return async () => {
    reading ??= read()
      .catch(() => null)
      .then((ms) => {
        reading = null
        const differs = last !== undefined && ms !== last
        last = ms
        if (differs) changed(ms)
        return ms
      })
    return last === undefined ? reading : last
  }
}
