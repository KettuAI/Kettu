import { systemPreferences } from 'electron'
import { keptBlink, usualCaretBlink } from './caret-blink'
import { broadcast } from './events'
import type { SafeIpcHandle } from './native-plugins/ipc'
import { output } from './system-model'

export function registerCaretIpc(handle: SafeIpcHandle): void {
  const usualBlink = keptBlink(
    () =>
      usualCaretBlink({
        platform: process.platform,
        env: process.env,
        macVersion: () => process.getSystemVersion(),
        macDefault: (key) => systemPreferences.getUserDefault(key, 'integer'),
        output,
      }),
    (ms) => broadcast('caret:usual-blink-changed', ms),
  )
  handle('caret:usual-blink', 0, () => usualBlink())
}
