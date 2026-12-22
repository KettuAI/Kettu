import { BrowserWindow, MessageChannelMain, utilityProcess } from 'electron'
import { compileCacheDir } from './compile-cache'
import { hostInspectEnv, hostInspector } from './debug-mode'
import hostBootPath from './host-boot?modulePath'
import {
  queryUtilityHostBusy,
  UtilityHostCore,
  type BusyQueryResult,
  type UtilityHostConfig,
  type UtilityHostEvent,
  type UtilityHostExitReason,
  type UtilityHostRuntime,
  type UtilityHostState,
} from './utility-host-core'

export { queryUtilityHostBusy }
export type {
  BusyQueryResult,
  UtilityHostConfig,
  UtilityHostEvent,
  UtilityHostExitReason,
  UtilityHostRuntime,
  UtilityHostState,
}

const ELECTRON_RUNTIME: UtilityHostRuntime = {
  fork: (modulePath, args, options) => {
    const cache = compileCacheDir()
    return cache
      ? utilityProcess.fork(hostBootPath, [...args, modulePath, cache], options)
      : utilityProcess.fork(modulePath, args, options)
  },
  windowIdOf: (webContents) => BrowserWindow.fromWebContents(webContents)?.id ?? -1,
  createMessageChannel: () => new MessageChannelMain(),
  inspectEnv: () => hostInspectEnv(),
  onInspector: (label, url) => hostInspector(label, url),
}

export class UtilityHost<ToChild, FromChild extends { type: string }> extends UtilityHostCore<
  ToChild,
  FromChild
> {
  constructor(config: UtilityHostConfig<ToChild, FromChild>) {
    super(config, ELECTRON_RUNTIME)
  }
}
