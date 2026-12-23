// What the remote desktop host asks of the computer it runs on, through Electron.

import { powerMonitor, powerSaveBlocker } from 'electron'
import type { DisplaySleepBlocker } from './display-wake'
import { isMacScreenLocked } from './screen-lock'

export const hostSystem = {
  displaySleepBlocker: {
    start: () => powerSaveBlocker.start('prevent-display-sleep'),
    stop: (id) => powerSaveBlocker.stop(id),
    isStarted: (id) => powerSaveBlocker.isStarted(id),
  } satisfies DisplaySleepBlocker,
  isScreenLocked: async (): Promise<boolean> =>
    process.platform === 'darwin'
      ? isMacScreenLocked()
      : powerMonitor.getSystemIdleState(1) === 'locked',
}

/** Has `changed` called as the OS session is locked and unlocked. */
export function followScreenLock(changed: (locked: boolean) => void): void {
  powerMonitor.on('lock-screen', () => changed(true))
  powerMonitor.on('unlock-screen', () => changed(false))
}
