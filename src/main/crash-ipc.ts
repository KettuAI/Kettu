// The calls about Kettu's own crashes: the notices of the last run, drawing without the graphics
// card, and what the page holds.

import type { IpcMainEvent } from 'electron'
import { pageLoad, type CrashSends } from '@shared/crashes'
import { dismissUnexpectedExit, unexpectedExitNotice } from './app-log'
import { isDebugRun, prepareRelaunch } from './debug-mode'
import { currentGraphics } from './graphics'
import { createLogger } from './log'
import type { SafeIpcHandle } from './native-plugins/ipc'
import { notePageLoad } from './page-load'
import type { QuitFlow } from './quit'

const log = createLogger('ipc')

type SafeIpcOn = (
  channel: keyof CrashSends,
  handler: (event: IpcMainEvent, ...args: unknown[]) => void,
) => void

export function registerCrashIpc(
  handle: SafeIpcHandle,
  on: SafeIpcOn,
  quit: Pick<QuitFlow, 'restart'>,
): void {
  handle('report:crash-notice', 0, () => unexpectedExitNotice())
  handle('report:dismiss-crash-notice', 0, () => dismissUnexpectedExit())
  handle('graphics:get', 0, () => currentGraphics().status())
  handle('graphics:set-acceleration', 1, (_, acceleration) => {
    if (typeof acceleration !== 'boolean') throw new Error('"acceleration" must be a boolean')
    return currentGraphics().setAcceleration(acceleration)
  })
  handle('graphics:dismiss-notice', 0, () => currentGraphics().dismissNotice())
  handle('graphics:restart', 0, () => {
    quit.restart(() => prepareRelaunch(isDebugRun()))
  })
  on('window:load', (event, value) => {
    const load = pageLoad(value)
    if (load) notePageLoad(event.sender, load)
    else log.warn('Rejected "window:load" that is not one')
  })
}
