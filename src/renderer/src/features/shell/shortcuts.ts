// The keyboard shortcuts the dialog lists, and their key caps.

import type { RunningSend } from '@shared/settings'
import {
  resolveShortcut,
  type CustomizableShortcutId,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'
import { HISTORY_SHORTCUTS } from '@renderer/app/history'
import { formatShortcut, shortcutKeys } from '@renderer/lib/platform'
import { PROMPT_STASH_PANEL_SHORTCUT, PROMPT_STASH_SHORTCUT } from '@renderer/stores/prompt-stash'

export type ShortcutGroupName = 'general' | 'sessions' | 'composer' | 'terminal'

export type ShortcutAction =
  | 'newSession'
  | 'newSessionNoProject'
  | 'searchSessions'
  | 'openProject'
  | 'settings'
  | 'toggleSidebar'
  | 'toggleAlwaysOnTop'
  | 'toggleWindow'
  | 'back'
  | 'forward'
  | 'history'
  | 'zoomIn'
  | 'zoomOut'
  | 'resetZoom'
  | 'showShortcuts'
  | 'close'
  | 'quit'
  | 'previousSession'
  | 'nextSession'
  | 'focusPane'
  | 'answerPermission'
  | 'cancelTurn'
  | 'findInSession'
  | 'jumpToMessage'
  | 'toggleSwarm'
  | 'send'
  | 'sendNow'
  | 'queue'
  | 'newLine'
  | 'focusComposer'
  | 'sideChat'
  | 'addFiles'
  | 'addMenu'
  | 'togglePromptStash'
  | 'stashPrompt'
  | 'toggleTerminal'
  | 'newTerminal'
  | 'askSelection'

export interface Shortcut {
  group: ShortcutGroupName
  action: ShortcutAction
  /** Keys joined by "+"; the last may be a range of keys such as "1-9". */
  keys: string
}

/** Every shortcut the app has, in the dialog's order; customizable ones follow user overrides. */
export function shortcutList(
  sendKey: 'enter' | 'mod-enter',
  runningSend: RunningSend = 'queue',
  desktop = true,
  overrides?: CustomShortcutOverrides | null,
  toggleWindow?: string,
): Shortcut[] {
  const keyOf = (id: CustomizableShortcutId): string => resolveShortcut(id, overrides)
  return [
    { group: 'general', action: 'newSession', keys: keyOf('newSession') },
    { group: 'general', action: 'newSessionNoProject', keys: keyOf('newSessionNoProject') },
    { group: 'general', action: 'searchSessions', keys: keyOf('searchSessions') },
    { group: 'general', action: 'openProject', keys: keyOf('openProject') },
    { group: 'general', action: 'settings', keys: keyOf('settings') },
    { group: 'general', action: 'toggleSidebar', keys: keyOf('toggleSidebar') },
    ...(desktop
      ? [
          {
            group: 'general' as const,
            action: 'toggleAlwaysOnTop' as const,
            keys: keyOf('toggleAlwaysOnTop'),
          },
          ...(toggleWindow
            ? [
                {
                  group: 'general' as const,
                  action: 'toggleWindow' as const,
                  keys: toggleWindow,
                },
              ]
            : []),
        ]
      : []),
    { group: 'general', action: 'back', keys: HISTORY_SHORTCUTS.back },
    { group: 'general', action: 'forward', keys: HISTORY_SHORTCUTS.forward },
    { group: 'general', action: 'history', keys: HISTORY_SHORTCUTS.all },
    { group: 'general', action: 'zoomIn', keys: 'Mod+=' },
    { group: 'general', action: 'zoomOut', keys: 'Mod+-' },
    { group: 'general', action: 'resetZoom', keys: 'Mod+0' },
    { group: 'general', action: 'showShortcuts', keys: keyOf('showShortcuts') },
    { group: 'general', action: 'close', keys: 'Mod+W' },
    ...(desktop ? [{ group: 'general' as const, action: 'quit' as const, keys: 'Mod+Q' }] : []),
    { group: 'sessions', action: 'previousSession', keys: keyOf('previousSession') },
    { group: 'sessions', action: 'nextSession', keys: keyOf('nextSession') },
    { group: 'sessions', action: 'focusPane', keys: 'Mod+1-9' },
    { group: 'sessions', action: 'answerPermission', keys: '1-9' },
    { group: 'sessions', action: 'cancelTurn', keys: 'Esc' },
    { group: 'sessions', action: 'findInSession', keys: 'Mod+F' },
    { group: 'sessions', action: 'jumpToMessage', keys: keyOf('jumpToMessage') },
    { group: 'sessions', action: 'toggleSwarm', keys: keyOf('toggleSwarm') },
    { group: 'composer', action: 'send', keys: sendKey === 'enter' ? 'Enter' : 'Mod+Enter' },
    {
      group: 'composer',
      action: runningSend === 'steer' ? 'queue' : 'sendNow',
      keys: sendKey === 'enter' ? 'Mod+Enter' : 'Mod+Shift+Enter',
    },
    { group: 'composer', action: 'newLine', keys: sendKey === 'enter' ? 'Shift+Enter' : 'Enter' },
    { group: 'composer', action: 'focusComposer', keys: keyOf('focusComposer') },
    { group: 'composer', action: 'sideChat', keys: keyOf('sideChat') },
    { group: 'composer', action: 'addFiles', keys: 'Mod+U' },
    { group: 'composer', action: 'addMenu', keys: 'Mod+Shift+A' },
    { group: 'composer', action: 'togglePromptStash', keys: PROMPT_STASH_PANEL_SHORTCUT },
    { group: 'composer', action: 'stashPrompt', keys: PROMPT_STASH_SHORTCUT },
    { group: 'terminal', action: 'toggleTerminal', keys: keyOf('toggleTerminal') },
    { group: 'terminal', action: 'newTerminal', keys: 'Ctrl+Shift+`' },
    { group: 'terminal', action: 'askSelection', keys: 'Mod+L' },
  ]
}

const KEY_RANGE = /^(\d)-(\d)$/

/** One key cap per key: the platform's symbols on macOS, words elsewhere. */
export function keyCaps(keys: string): string[] {
  return shortcutKeys(keys).flatMap((key) => {
    const range = KEY_RANGE.exec(key)
    if (range) return [`${range[1]}–${range[2]}`]
    if (key === 'Enter') return ['↵']
    return [formatShortcut(key)]
  })
}
