// Kettu's shortcuts typed while a frame has the keyboard in a browser, where no main process sees
// them: the frame's own script passes them on, and the window takes only those it asked for.

import type { ForwardedKey } from '@shared/ipc'
import {
  CUSTOMIZABLE_SHORTCUTS,
  matchesShortcutEvent,
  resolveShortcut,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'

/**
 * The shortcuts the web client acts on wherever the keyboard is. The rest stay with the page in the
 * frame or the browser, such as finding, and the panes' numbers as far as there are panes.
 */
export function frameShortcuts(
  overrides: CustomShortcutOverrides,
  platform: string,
  panes: number,
): string[] {
  return [
    ...CUSTOMIZABLE_SHORTCUTS.filter((def) => !def.desktopOnly && !def.focusScope).map((def) =>
      resolveShortcut(def.id, overrides),
    ),
    ...(platform === 'darwin' ? ['Mod+[', 'Mod+]'] : ['Alt+Left', 'Alt+Right']),
    ...(panes > 1 ? Array.from({ length: Math.min(panes, 9) }, (_, i) => `Mod+${i + 1}`) : []),
  ].filter((shortcut) => shortcut !== '')
}

const listeners = new Set<(key: ForwardedKey) => void>()

/** `app.onShortcut` of the web client. */
export function onFrameKey(listener: (key: ForwardedKey) => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Passes on a key a frame says was typed in it, if it is one of `shortcuts`. */
export function passFrameKey(
  key: ForwardedKey,
  shortcuts: readonly string[],
  platform: string,
): void {
  if (!shortcuts.some((shortcut) => matchesShortcutEvent(key, shortcut, platform))) return
  for (const listener of listeners) listener(key)
}
