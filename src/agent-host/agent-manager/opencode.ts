import { HostedRun, type HostedRunHooks } from '../hosted-run'
import { OpenCodeClient, type OpenCodeClientOptions } from '../opencode/client'
import { HELD_ENV, OpenCodeFolders } from '../opencode/folders'
import { startAccountServer } from '../opencode/server'
import type { Slot } from './slot'

/** Keep account work off the server that loads a trusted folder's own plugins. */
export function openCodeClientFor(
  slot: Slot,
  options: Omit<OpenCodeClientOptions, 'api' | 'startServer'>,
  hooks: HostedRunHooks | null,
): OpenCodeClient {
  const detected = slot.h.detection?.state === 'available' ? slot.h.detection : null
  const retiring = () =>
    slot.stopping !== null ||
    slot.openCodeRestartPending ||
    slot.proxyRestartPending ||
    slot.unhealthyRestartPending
  const running =
    !retiring() && (slot.state === 'ready' || slot.state === 'starting') ? slot.launchSpec : null
  const spec = running ?? detected?.spec
  const env = { ...options.env, ...spec?.env, ...HELD_ENV }
  return new OpenCodeClient({
    ...options,
    program: spec?.command ?? detected?.cli?.path ?? options.program,
    env,
    get api() {
      if (retiring()) return undefined
      const connection = slot.runtime?.connection
      return connection instanceof OpenCodeFolders ? connection.accountApi : undefined
    },
    startServer:
      spec && hooks
        ? () =>
            startAccountServer({
              def: slot.def,
              spec: { ...spec, env: HELD_ENV },
              env,
              spawn: new HostedRun(options.platform, hooks).spawn,
            })
        : undefined,
  })
}
