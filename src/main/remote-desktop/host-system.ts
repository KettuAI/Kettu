// What the remote desktop host asks of the computer it runs on, through Electron.

import { clipboard, powerMonitor, powerSaveBlocker } from 'electron'
import { ownClipboard } from './clipboard'
import type { DisplaySleepBlocker } from './display-wake'
import { isMacScreenLocked } from './screen-lock'

export const hostSystem = {
  clipboard: ownClipboard(clipboard),
  displaySleepBlocker: {
    start: () => powerSaveBlocker.start('prevent-display-sleep'),
    stop: (id) => powerSaveBlocker.stop(id),
    isStarted: (id) => powerSaveBlocker.isStarted(id),
  } satisfies DisplaySleepBlocker,
  isScreenLocked: async (): Promise<boolean | null> => {
    if (process.platform === 'darwin') return isMacScreenLocked()
    const state = powerMonitor.getSystemIdleState(1)
    return state === 'unknown' ? null : state === 'locked'
  },
}

/** Has `changed` called as the OS session is locked and unlocked. */
export function followScreenLock(changed: (locked: boolean) => void): void {
  powerMonitor.on('lock-screen', () => changed(true))
  powerMonitor.on('unlock-screen', () => changed(false))
}
