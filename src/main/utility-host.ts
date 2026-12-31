import { BrowserWindow, MessageChannelMain, utilityProcess } from 'electron'
import { compileCacheDir } from './compile-cache'
import { hostInspectEnv, hostInspector } from './debug-mode'
import hostBootPath from './host-boot?modulePath'
import { HostAhead } from './host-ahead'
import {
  forkHost,
  queryUtilityHostBusy,
  UtilityHostCore,
  type BusyQueryResult,
  type HostProcess,
  type UtilityHostConfig,
  type UtilityHostEvent,
  type UtilityHostExitReason,
  type UtilityHostRuntime,
  type UtilityHostState,
} from './utility-host-core'

export { queryUtilityHostBusy }
export type {
  BusyQueryResult,
  HostProcess,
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

/** Forks a host's process now, for a `UtilityHost` made later to take at its first start. */
export function startAhead(host: HostProcess): HostAhead {
  return new HostAhead(host.label, () => forkHost(host, ELECTRON_RUNTIME))
}
