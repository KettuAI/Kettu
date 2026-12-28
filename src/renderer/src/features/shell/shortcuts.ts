// The keyboard shortcuts the dialog lists, and their key caps.

import type { RunningSend } from '@shared/settings'
import {
  buildShortcutList,
  type CustomShortcutOverrides,
  type Shortcut,
  type ShortcutAction,
  type ShortcutGroupName,
  type StopSessionShortcut,
} from '@shared/shortcuts'
import { HISTORY_SHORTCUTS } from '@renderer/app/history'
import { i18n } from '@renderer/lib/i18n'
import { formatShortcut, isMac, platform, shortcutKeys } from '@renderer/lib/platform'
import { PROMPT_STASH_SHORTCUT } from '@renderer/stores/prompt-stash'

export type { Shortcut, ShortcutAction, ShortcutGroupName }

/** Every shortcut the app has, in the dialog's order; customizable ones follow user overrides. */
export function shortcutList(
  sendKey: 'enter' | 'mod-enter',
  runningSend: RunningSend = 'queue',
  desktop = true,
  overrides?: CustomShortcutOverrides | null,
  toggleWindow?: string,
  captureArea?: string,
  stopSession?: StopSessionShortcut,
): Shortcut[] {
  return buildShortcutList({
    sendKey,
    runningSend,
    desktop,
    overrides,
    toggleWindow,
    captureArea,
    stopSession,
    historyShortcuts: HISTORY_SHORTCUTS,
    stashPromptShortcut: PROMPT_STASH_SHORTCUT,
    platform,
  })
}

const KEY_RANGE = /^(\d)-(\d)$/

/** One key cap per key: the platform's symbols on macOS, words elsewhere. */
export function keyCaps(keys: string): string[] {
  if (keys === 'Esc Esc') return ['Esc', 'Esc']
  return shortcutKeys(keys).flatMap((key) => {
    const range = KEY_RANGE.exec(key)
    if (range) return [`${range[1]}–${range[2]}`]
    if (key === 'Enter') return ['↵']
    if (key === 'Wheel') return [i18n.t('shell:shortcuts.wheel')]
    return [formatShortcut(key)]
  })
}

/** Whether a search finds a shortcut: by its texts, or its keys as shown or with spaces between. */
export function shortcutMatches(query: string, keys: string, ...texts: string[]): boolean {
  const caps = keyCaps(keys)
  return [...texts, caps.join(isMac ? '' : '+'), caps.join(' '), keys]
    .join(' ')
    .toLowerCase()
    .includes(query.trim().toLowerCase())
}
