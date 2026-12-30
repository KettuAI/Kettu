import { open } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { SpawnedAgent } from '../agent-process'
import { binaryProgramOf } from '../catalog'
import { HostError } from '../errors'
import { HostedRun, type HostedRunHooks } from '../hosted-run'
import { t } from '../i18n'
import { OpenCodeClient, type OpenCodeClientOptions } from '../opencode/client'
import { HELD_ENV, OpenCodeFolders } from '../opencode/folders'
import { startAccountServer } from '../opencode/server'
import { sleepWithAbort } from '../spawn-retry'
import { unwrapDelegatedCommand } from '../windows-nvm-proxy'
import { settleRefreshes } from './prepare-remove'
import { isNodeBinary } from './program'
import type { Slot } from './slot'

function updating(slot: Slot): boolean {
  const { task } = slot.h
  return task?.kind === 'update' && task.state === 'running'
}

export function openCodeAccountsBlocked(slot: Slot, platform: Platform): boolean {
  return slot.removing || (platform === 'win32' && updating(slot))
}

export function openCodeAccountSignal(slot: Slot, platform: Platform): AbortSignal {
  if (openCodeAccountsBlocked(slot, platform)) return AbortSignal.abort()
  return (slot.openCodeAccountAbort ??= new AbortController()).signal
}

export function openCodeInUse(
  slots: readonly Slot[],
  servers: ReadonlyMap<SpawnedAgent, Slot>,
): boolean {
  const owners = new Set(servers.values())
  return slots.some(
    (s) =>
      s.launched ||
      s.starting ||
      s.stopping ||
      s.providersRun ||
      s.providerActionRun ||
      owners.has(s),
  )
}

/** An update must refuse to replace a locked executable, even after all known processes exit. */
export async function waitForOpenCodeRelease(
  slots: readonly Slot[],
  platform: Platform,
): Promise<void> {
  const [slot] = slots
  if (platform !== 'win32' || slot?.def.id !== 'opencode' || !updating(slot)) return
  // Standalone CLI children are not in the account server map.
  const runs = slots.flatMap((s) => [s.providersRun, s.providerActionRun])
  await settleRefreshes(runs.filter((run) => run !== null))
  if (!(await waitForOpenCodeUnlock(slot))) {
    throw new HostError('busy', t('agent.stillRunning', { agent: slot.def.name }))
  }
}

/** Removal only waits while no other account needs the executable. */
export async function waitForOpenCodeUnlock(slot: Slot, inUse?: () => boolean): Promise<boolean> {
  if (inUse?.()) return false
  const command = slot.h.cliInstallTarget ?? binaryProgramOf(slot.def, slot.h.detection)
  if (!command || !path.win32.isAbsolute(command)) return true
  const program = await unwrapDelegatedCommand(command)
  if (!/\.exe$/i.test(program) || isNodeBinary(program, 'win32')) return true
  // Windows can keep the file locked briefly after the child reports both exit and close.
  for (const wait of [0, 25, 50, 100, 200, 400]) {
    if (wait) {
      await sleepWithAbort(wait)
      if (inUse?.()) return false
    }
    try {
      const handle = await open(program, 'r+')
      await handle.close()
      return true
    } catch (error) {
      // Leave access checks for read-only installations to the installer.
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY') return true
    }
  }
  return false
}

/** Invalidate clients before their server disappears, so reads cannot restart the CLI. */
export function cancelOpenCodeAccounts(slots: readonly Slot[]): void {
  for (const slot of slots) {
    slot.openCodeAccountAbort?.abort()
    slot.openCodeAccountAbort = null
  }
}

export async function stopOpenCodeAccounts(
  slots: readonly Slot[],
  servers: ReadonlyMap<SpawnedAgent, Slot>,
  stop: (slot: Slot, child: SpawnedAgent) => Promise<void>,
): Promise<void> {
  const [owner] = slots
  if (owner?.def.id !== 'opencode') return
  const children = [...servers].filter(([, slot]) => slots.includes(slot))
  await Promise.all(children.map(([child, slot]) => stop(slot, child)))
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
  const pending = openCodeAccountSignal(slot, options.platform)
  const signal = options.signal ? AbortSignal.any([options.signal, pending]) : pending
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
