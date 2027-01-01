// What pages ask of the app's other windows: those of other computers' screens and those that each
// show one session or one tab.

import { registerScreenWindowIpc, type ScreenWindows } from './remote-desktop/screen-windows'
import { registerSessionWindowIpc } from './session-windows'
import { registerTabWindowIpc } from './tab-windows'

type Handle = Parameters<typeof registerScreenWindowIpc>[0] &
  Parameters<typeof registerSessionWindowIpc>[0]
type On = Parameters<typeof registerScreenWindowIpc>[1] &
  Parameters<typeof registerSessionWindowIpc>[1]

export function registerWindowIpc(handle: Handle, on: On, screenWindows: ScreenWindows): void {
  registerScreenWindowIpc(handle, on, screenWindows)
  registerSessionWindowIpc(handle, on)
  registerTabWindowIpc(handle, on)
}
