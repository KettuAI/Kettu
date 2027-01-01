// `window.kettu.hosts` of the page a computer serves itself, which reaches that computer alone.

import type { KettuApi } from '@shared/ipc'
import type { LinkError } from '@shared/remote/link'

export function refused(what: string): Promise<never> {
  const error: LinkError = {
    name: 'PortRequestError',
    code: 'unknown_method',
    message: `The web client cannot ${what}`,
  }
  return Promise.reject(error)
}

const refuse = (): Promise<never> => refused('connect to other hosts')
const never = (): (() => void) => () => {}

export const REFUSED_HOSTS: KettuApi['hosts'] = {
  status: refuse,
  pair: refuse,
  sshConfig: refuse,
  addSsh: refuse,
  chooseKeyFile: refuse,
  closePairing: refuse,
  discover: refuse,
  pairDiscovered: refuse,
  matchPairing: refuse,
  rename: refuse,
  setDisplayName: refuse,
  setAddresses: refuse,
  setRelayRoute: refuse,
  remove: refuse,
  disconnect: refuse,
  retry: refuse,
  retryP2p: refuse,
  measureRelays: refuse,
  updateSsh: refuse,
  changeSsh: refuse,
  reconnect: refuse,
  setSshStartup: refuse,
  setSshIdleTimeout: refuse,
  uninstall: refuse,
  wslDistros: refuse,
  addWsl: refuse,
  updateWsl: refuse,
  wakeWsl: refuse,
  disconnectWsl: refuse,
  setWslStartup: refuse,
  uninstallWsl: refuse,
  onChanged: never,
  onPairing: never,
  request: refuse,
  onSession: never,
}
