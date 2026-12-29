import { open } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Platform } from '@shared/platform'
import type { SpawnedAgent } from '../agent-process'
import { binaryProgramOf } from '../catalog'
import { HostError } from '../errors'
import { HostedRun, type HostedRunHooks } from '../hosted-run'
import { t } from '../i18n'
import { OpenCodeClient, type OpenCodeClientOptions } from '../opencode/client'
import { HELD_ENV, OpenCodeFolders } from '../opencode/folders'
import { startAccountServer } from '../opencode/server'
import type { Slot } from './slot'

function accountSignal(slot: Slot, options: OpenCodeClientOptions): AbortSignal {
  const { task } = slot.h
  if (
    slot.removing ||
    (options.platform === 'win32' && task?.kind === 'update' && task.state === 'running')
  ) {
    return AbortSignal.abort()
  }
  const pending = (slot.openCodeAccountAbort ??= new AbortController())
  return options.signal ? AbortSignal.any([options.signal, pending.signal]) : pending.signal
}

/** Windows can keep an executable locked briefly after the child reports both exit and close. */
async function waitForRelease(slot: Slot): Promise<void> {
  const program = binaryProgramOf(slot.def, slot.h.detection)
  if (!program || !path.win32.isAbsolute(program) || !/\.exe$/i.test(program)) return
  for (const wait of [0, 25, 50, 100, 200, 400]) {
    if (wait) await delay(wait)
    try {
      const handle = await open(program, 'r+')
      await handle.close()
      return
    } catch (error) {
      // Leave access checks for read-only installations to the installer.
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY') return
    }
  }
  throw new HostError('busy', t('agent.stillRunning', { agent: slot.def.name }))
}

/** Invalidate the old clients first so a failed read cannot spawn a standalone process. */
export async function stopOpenCodeAccounts(
  slots: readonly Slot[],
  servers: ReadonlyMap<SpawnedAgent, Slot>,
  platform: Platform,
  stop: (slot: Slot, child: SpawnedAgent) => Promise<void>,
): Promise<void> {
  const [owner] = slots
  if (owner?.def.id !== 'opencode') return
  for (const slot of slots) {
    slot.openCodeAccountAbort?.abort()
    slot.openCodeAccountAbort = null
  }
  const children = [...servers].filter(([, slot]) => slots.includes(slot))
  await Promise.all(children.map(([child, slot]) => stop(slot, child)))
  if (platform === 'win32' && (children.length > 0 || owner.h.task?.kind === 'update')) {
    await waitForRelease(owner)
  }
}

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
  const signal = accountSignal(slot, options)
  return new OpenCodeClient({
    ...options,
    signal,
    program: spec?.command ?? detected?.cli?.path ?? options.program,
    env,
    get api() {
      if (retiring()) return undefined
      const connection = slot.runtime?.connection
      return connection instanceof OpenCodeFolders ? connection.accountApi : undefined
    },
    onStartError: () => hooks?.event('account server failed', 'using standalone CLI'),
    startServer:
      spec && hooks
        ? () =>
            startAccountServer(
              {
                def: slot.def,
                spec: { ...spec, env: HELD_ENV },
                env,
                spawn: new HostedRun(options.platform, hooks).spawn,
              },
              signal,
            )
        : undefined,
  })
}
