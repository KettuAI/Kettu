// IPC handlers for desktop Computer use status, permission prompts, app icons, and app picking.

import type { BrowserWindow } from 'electron'
import { isComputerPermissionKind } from '@shared/computer-use'
import type { IpcInvokeChannel, IpcInvokeResult } from '@shared/ipc'
import {
  computerAppIcon,
  computerUseStatus,
  pickComputerApp,
  requestComputerPermission,
} from './computer-use'

type ComputerIpcHandle = <C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  fn: (
    caller: { window: BrowserWindow | null; event: unknown },
    ...args: unknown[]
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
) => void

export function registerComputerIpc(
  handle: ComputerIpcHandle,
  absolutePath: (value: unknown) => string,
): void {
  handle('computer:status', 0, () => computerUseStatus())
  handle('computer:request-permission', 1, (_, kind) => {
    if (!isComputerPermissionKind(kind)) {
      throw new Error('The permission must be accessibility or screen-recording')
    }
    return requestComputerPermission(kind)
  })
  handle('computer:app-icon', 1, (_, path) => computerAppIcon(absolutePath(path)))
  handle('computer:pick-app', 0, ({ window }) => pickComputerApp(window))
}
